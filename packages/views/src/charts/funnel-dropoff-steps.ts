import { type BreakdownRowKind, asFiniteNumber, cellText, toBreakdownRows } from "./series/breakdown-rows"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { resolveSeriesColors } from "@maple/ui/lib/semantic-series-colors"
import { Number as Num, Array as Arr, String as Str } from "effect"

// The step derivation of `FunnelDropoffChart`: one column per step, with timing and leavers when the
// route sends them.

export interface Leaver {
	readonly name: string
	readonly count: number
}

export interface Step {
	readonly name: string
	readonly unnamed: boolean
	readonly value: number
	readonly ofFirst: number
	readonly ofPrev: number | null
	readonly dropped: number
	readonly p50Ms?: number | undefined
	readonly p90Ms?: number | undefined
	readonly leavers: ReadonlyArray<Leaver>
	readonly groups: ReadonlyArray<{ name: string; color: string; value: number; prev: number }>
}

const LEAVERS_SHOWN = 4
const ENDED_LABEL = "Nothing after"

type Row = Readonly<Record<string, unknown>>

/** Coarse, human durations. */
export const fmtSpan = (ms: number): string => {
	if (!Number.isFinite(ms) || ms <= 0) return EMPTY_VALUE
	const s = Num.round(Num.divideUnsafe(ms, 1000), 0)
	if (s < 60) return `${s}s`
	// Under ten minutes the seconds are the difference between a p50 and a p90.
	if (s < 600)
		return Num.remainder(s, 60) === 0
			? `${Num.divideUnsafe(s, 60)}m`
			: `${Math.floor(Num.divideUnsafe(s, 60))}m ${Num.remainder(s, 60)}s`
	const m = Num.round(Num.divideUnsafe(s, 60), 0)
	if (m < 60) return `${m}m`
	const h = Math.floor(Num.divideUnsafe(m, 60))
	if (h < 24) return Num.remainder(m, 60) === 0 ? `${h}h` : `${h}h ${Num.remainder(m, 60)}m`
	const d = Math.floor(Num.divideUnsafe(h, 24))
	return Num.remainder(h, 24) === 0 ? `${d}d` : `${d}d ${Num.remainder(h, 24)}h`
}

const isRecord = (entry: unknown): entry is Row => typeof entry === "object" && entry !== null

const toLeavers = (value: unknown): ReadonlyArray<Leaver> =>
	Arr.isArray(value)
		? Arr.filter(
				Arr.map(Arr.filter(value, isRecord), (entry) => ({
					name: typeof entry.name === "string" ? entry.name : "",
					count: asFiniteNumber(entry.count),
				})),
				(entry) => entry.count > 0,
			)
		: []

const optionalNumber = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined

const groupedSteps = (rows: ReadonlyArray<Row>, valueField: string) => {
	const groups = [...new Set(Arr.map(rows, (row) => String(row.group)))]
	const order: Array<string> = []
	const byName = new Map<string, { value: number; byGroup: Map<string, number> }>()
	Arr.forEach(rows, (row) => {
		const raw = Str.trim(cellText(row.name))
		const name = raw === "" ? "(no value)" : raw
		const existing = byName.get(name)
		const step = existing ?? { value: 0, byGroup: new Map<string, number>() }
		if (existing === undefined) {
			byName.set(name, step)
			order.push(name)
		}
		const value = asFiniteNumber(row[valueField])
		const group = String(row.group)
		step.byGroup.set(group, Num.sum(step.byGroup.get(group) ?? 0, value))
		step.value = Num.sum(step.value, value)
	})
	const colors = resolveSeriesColors(groups)
	const first = byName.get(order[0] ?? "")?.value ?? 0
	const steps = Arr.map(order, (name, index): Step => {
		const step = byName.get(name) ?? { value: 0, byGroup: new Map<string, number>() }
		const prev = index > 0 ? byName.get(order[Num.decrement(index)] ?? "") : undefined
		return {
			name,
			unnamed: name === "(no value)",
			value: step.value,
			ofFirst: first > 0 ? Num.divideUnsafe(step.value, first) : 0,
			ofPrev: prev !== undefined && prev.value > 0 ? Num.divideUnsafe(step.value, prev.value) : null,
			dropped: prev !== undefined ? Num.ReducerMax.combine(0, Num.subtract(prev.value, step.value)) : 0,
			leavers: [],
			groups: Arr.map(groups, (group) => ({
				name: group,
				color: colors.get(group) ?? "",
				value: step.byGroup.get(group) ?? 0,
				prev: prev?.byGroup.get(group) ?? step.byGroup.get(group) ?? 0,
			})),
		}
	})
	return { steps, legend: Arr.map(groups, (name) => ({ name, color: colors.get(name) ?? "" })) }
}

export type DropoffSteps = Readonly<{
	steps: ReadonlyArray<Step>
	legend: ReadonlyArray<{ readonly name: string; readonly color: string }>
}>

/** Grouped or plain. */
export const toSteps = (
	source: ReadonlyArray<Row>,
	valueField: string,
	rowKind?: BreakdownRowKind,
): DropoffSteps => {
	const grouped = Arr.filter(source, (row) => typeof row.group === "string")
	if (grouped.length > 0 && grouped.length === source.length) return groupedSteps(grouped, valueField)
	const rows = toBreakdownRows(source, valueField, rowKind)
	const first = rows[0]?.value ?? 0
	return {
		legend: [],
		steps: Arr.map(rows, (row, index): Step => {
			const raw = source[index] ?? {}
			const prev = rows[Num.decrement(index)]
			return {
				...row,
				ofFirst: first > 0 ? Num.divideUnsafe(row.value, first) : 0,
				ofPrev: prev !== undefined && prev.value > 0 ? Num.divideUnsafe(row.value, prev.value) : null,
				dropped:
					prev !== undefined ? Num.ReducerMax.combine(0, Num.subtract(prev.value, row.value)) : 0,
				p50Ms: optionalNumber(raw.p50Ms),
				p90Ms: optionalNumber(raw.p90Ms),
				leavers: toLeavers(raw.leavers),
				groups: [],
			}
		}),
	}
}

/** `leaverRows`: the top leavers as shares of everyone who dropped, the remainder as "Other". */
export const leaverRows = (leavers: ReadonlyArray<Leaver>, dropped: number) => {
	const shown = leavers.slice(0, LEAVERS_SHOWN)
	const named = Arr.reduce(shown, 0, (acc, entry) => Num.sum(acc, entry.count))
	const rows = Arr.map(shown, (entry) => ({
		name: entry.name === "" ? ENDED_LABEL : entry.name,
		ended: entry.name === "",
		share: Num.ReducerMin.combine(1, Num.divideUnsafe(entry.count, dropped)),
	}))
	const rest = Num.subtract(dropped, named)
	return rest > 0 && leavers.length > LEAVERS_SHOWN
		? [...rows, { name: "Other", ended: true, share: Num.divideUnsafe(rest, dropped) }]
		: rows
}
