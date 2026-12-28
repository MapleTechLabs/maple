/** What the check found, worked out from the compared items and the imported days. */
import type { V2Migration, V2MigrationDay, V2MigrationItem } from "@maple/domain/http/v2"
import { dayCheckOf } from "@maple/domain/migration/check"
import type {
	MigrationCheckPart,
	MigrationHistorySignal,
	MigrationItemKind,
} from "@maple/domain/migration/model"
import { countLabel } from "@maple/ui/lib/format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { Array as Arr, Number as Num, Option, Order, Record as Rec } from "effect"
import { countOf, setupKinds } from "./derive"
import { activeToolNames, type Clock, KIND_NOUN, listOf, toolNameOf } from "./format"

/** The check has begun, so there are results to show. A migration that is over shows them in the past step. */
export const hasResults = ({ next_step, check_started_at }: V2Migration): boolean =>
	next_step.step === "check" && next_step.code !== "finished" && check_started_at !== null

/** The kinds with something in Maple to compare. */
export const resultKinds = (migration: V2Migration): ReadonlyArray<MigrationItemKind> =>
	Arr.filter(setupKinds(migration), (kind) => countOf(migration, kind, "created") > 0)

export type KindResult = Readonly<{
	created: number
	compared: number
	matches: number
	differs: number
	accepted: number
}>

export const kindResult = (migration: V2Migration, kind: MigrationItemKind): KindResult => {
	const matches = countOf(migration, kind, "matches")
	const differs = countOf(migration, kind, "differs")
	const accepted = countOf(migration, kind, "accepted")
	return {
		created: countOf(migration, kind, "created"),
		compared: Num.sumAll([matches, differs, accepted]),
		matches,
		differs,
		accepted,
	}
}

/** How far Maple is off, as a share of the old tool's number. */
export const distanceOf = ({ expected, actual }: MigrationCheckPart): number => {
	if (expected === null || actual === null || expected === actual) return 0
	if (expected === 0) return Number.POSITIVE_INFINITY
	const share = Num.divideUnsafe(Num.subtract(actual, expected), expected)
	return share < 0 ? -share : share
}

const furthestOf = (parts: ReadonlyArray<MigrationCheckPart>): MigrationCheckPart | null =>
	Arr.reduce(parts, null as MigrationCheckPart | null, (furthest, part) =>
		furthest === null || distanceOf(part) > distanceOf(furthest) ? part : furthest,
	)

const isNumeric = ({ expected, actual }: MigrationCheckPart) => expected !== null && actual !== null

/** The number that is furthest off: it stands for the whole item. One that differs goes before one that matches. */
export const worstPart = ({ check }: V2MigrationItem): MigrationCheckPart | null => {
	const parts = check?.parts ?? []
	return furthestOf(Arr.filter(parts, (part) => !part.matches)) ?? furthestOf(Arr.filter(parts, isNumeric))
}

/** The compared items, those that differ first and then the furthest off. */
export const sortedResults = (items: ReadonlyArray<V2MigrationItem>): ReadonlyArray<V2MigrationItem> =>
	Arr.sort(
		Arr.filter(items, (item) => item.check !== null),
		Order.combine(
			Order.mapInput(Order.Boolean, (item: V2MigrationItem) => item.check_state === "matches"),
			Order.flip(
				Order.mapInput(Order.Number, (item: V2MigrationItem) => {
					const part = worstPart(item)
					return part === null ? 0 : distanceOf(part)
				}),
			),
		),
	)

/** "at most 1.7% apart"; null without numbers, or where small whole numbers make the percentage say nothing. */
export const apartLabel = (items: ReadonlyArray<V2MigrationItem>): string | null => {
	const parts = Arr.filter(
		Arr.flatMap(items, ({ check }) => check?.parts ?? []),
		isNumeric,
	)
	if (!Arr.isReadonlyArrayNonEmpty(parts)) return null
	const percent = Num.multiply(Arr.max(Arr.map(parts, distanceOf), Num.Order), 100)
	if (percent > 5) return null
	if (percent === 0) return "no difference"
	return percent < 0.1 ? "less than 0.1% apart" : `at most ${Num.round(percent, 1)}% apart`
}

export type SignalResult = Readonly<{
	tool: string
	signal: MigrationHistorySignal
	days: number
	same: number
	/** Days Maple has not counted yet. */
	open: number
	/** The days that differ, oldest first. */
	differing: ReadonlyArray<string>
	/** Records of the days Maple has counted: what the old tool has, and what Maple has. */
	expected: number
	actual: number
}>

type HistoryDay = V2MigrationDay & Readonly<{ signal: MigrationHistorySignal }>

/** The days that were sent. Errors come whole and are not counted by day. */
const sentDays = (days: ReadonlyArray<V2MigrationDay>): ReadonlyArray<HistoryDay> =>
	Arr.filter(days, (day): day is HistoryDay => day.uploaded && day.signal !== "issues")

export const signalResults = (days: ReadonlyArray<V2MigrationDay>): ReadonlyArray<SignalResult> =>
	Arr.map(
		Rec.values(Arr.groupBy(sentDays(days), ({ tool, signal }) => `${tool}/${signal}`)),
		(own): SignalResult => {
			const counted = Arr.filter(own, (day) => dayCheckOf(day) !== "open")
			return {
				tool: own[0].tool,
				signal: own[0].signal,
				days: own.length,
				same: Arr.filter(own, (day) => dayCheckOf(day) === "matches").length,
				open: Num.subtract(own.length, counted.length),
				differing: Arr.sort(
					Arr.flatMap(own, (day) => (dayCheckOf(day) === "differs" ? [day.day] : [])),
					Order.String,
				),
				expected: Num.sumAll(Arr.map(counted, (day) => day.source_records ?? day.uploaded_records)),
				// What was cut is in Maple already.
				actual: Num.sumAll(
					Arr.map(counted, (day) => Num.sum(day.maple_records ?? 0, day.cut_records)),
				),
			}
		},
	)

/** Maple may still find more: a day it has not counted, or of which it has less than was imported. */
export const isStillCounted = (days: ReadonlyArray<V2MigrationDay>): boolean =>
	Arr.some(
		sentDays(days),
		({ imported_records, maple_records }) => maple_records === null || maple_records < imported_records,
	)

export type HistoryResult = Readonly<{ days: number; same: number; differs: number; open: number }>

/** Calendar days: one is the same when every signal of it is. Null without any. */
export const historyResult = (days: ReadonlyArray<V2MigrationDay>): HistoryResult | null => {
	const byDay = Arr.map(Rec.values(Arr.groupBy(sentDays(days), ({ day }) => day)), (own) => {
		const checks = Arr.map(own, dayCheckOf)
		return checks.includes("differs") ? "differs" : checks.includes("open") ? "open" : "matches"
	})
	if (byDay.length === 0) return null
	const countIn = (state: (typeof byDay)[number]) => Arr.filter(byDay, (day) => day === state).length
	return {
		days: byDay.length,
		same: countIn("matches"),
		differs: countIn("differs"),
		open: countIn("open"),
	}
}

/** `history`: null without any, "unknown" until it is read and counted. */
export const resultTitle = (migration: V2Migration, history: HistoryResult | "unknown" | null): string => {
	const [tool, ...others] = activeToolNames(migration)
	const old = tool !== undefined && others.length === 0 ? tool : "your old tools"
	const results = Arr.map(resultKinds(migration), (kind) => ({ kind, ...kindResult(migration, kind) }))
	const compared = Num.sumAll(Arr.map(results, (result) => result.compared))
	const matches = Num.sumAll(Arr.map(results, (result) => result.matches))
	const isFinished = migration.check_finished_at !== null
	const isHistorySame = history === null || (history !== "unknown" && history.same === history.days)
	if (compared === 0) {
		if (history === null || history === "unknown" || history.open === history.days)
			return "Nothing is compared yet"
		return `${history.same.toLocaleString("en-US")} of ${countLabel(history.days, "day")} of history match ${old}${isFinished ? "" : " so far"}`
	}
	if (matches === compared && isHistorySame)
		return isFinished ? `Everything in Maple matches ${old}` : `Everything matches ${old} so far`
	const kinds = Arr.filter(results, (result) => result.compared > 0)
	// The rows name them: more than two would not fit on a phone.
	const nouns = kinds.length > 2 ? "" : ` ${listOf(Arr.map(kinds, ({ kind }) => KIND_NOUN[kind][1]))}`
	return `${matches.toLocaleString("en-US")} of ${compared.toLocaleString("en-US")}${nouns} match ${old}${isFinished ? "" : " so far"}`
}

/** `MATCH_RULE` in short. An SLO's stricter one only where there is an SLO. */
const matchWords = (items: ReadonlyArray<V2MigrationItem>): string =>
	Arr.some(items, ({ kind, check }) => kind === "slo" && check !== null)
		? "Numbers within 5% count as the same, small ones within 1, and SLOs within 0.1 points."
		: "Numbers within 5% count as the same, and small ones within 1."

/** The period the items were compared over, and what counts as the same. */
export const resultDescription = (items: ReadonlyArray<V2MigrationItem>, { timeZone }: Clock): string => {
	const checks = Arr.flatMap(items, ({ check }) => (check === null ? [] : [check]))
	if (!Arr.isReadonlyArrayNonEmpty(checks)) return matchWords(items)
	const dayOf = (at: string) => formatDateInTimezone(at, { timeZone, withYear: false })
	const from = dayOf(
		Arr.min(
			Arr.map(checks, (check) => check.from),
			Order.String,
		),
	)
	const to = dayOf(
		Arr.max(
			Arr.map(checks, (check) => check.to),
			Order.String,
		),
	)
	return `Compared over ${from === to ? from : `${from} to ${to}`}. ${matchWords(items)}`
}

/** How often the only alert to turn on fired in both tools; null for several, or without its numbers. */
export const onlyAlertDetail = (
	migration: V2Migration,
	items: ReadonlyArray<V2MigrationItem>,
	{ timeZone }: Clock,
): string | null => {
	const [ready, ...others] = migration.alerts_to_turn_on
	if (migration.next_step.code !== "turn_on_alerts" || ready === undefined || others.length > 0) return null
	const item = Option.getOrUndefined(Arr.findFirst(items, ({ id }) => id === ready.id))
	const check = item?.check ?? null
	const fired = Option.getOrUndefined(Arr.findFirst(check?.parts ?? [], ({ name }) => name === "fired"))
	if (item === undefined || check === null || fired == null) return null
	if (fired.expected === null || fired.actual === null) return null
	const since = formatDateInTimezone(check.from, { timeZone, withYear: false })
	return `It fired ${countLabel(fired.expected, "time")} in ${toolNameOf(migration, item.tool)} since ${since}, and would have fired ${countLabel(fired.actual, "time")} in Maple. The old one stays on, so you may get both.`
}
