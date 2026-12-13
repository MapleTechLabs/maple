import { floor } from "@maple/math"
import type { AdvisorySeverity } from "@maple/domain/runtime-advisories"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

// CVSS 3.0 / 3.1 base score from a vector string (FIRST's specification, section 7). Advisories
// without a curated severity (most Go ones) only carry the vector.

const WEIGHTS = {
	AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
	AC: { L: 0.77, H: 0.44 },
	UI: { N: 0.85, R: 0.62 },
	CIA: { H: 0.56, L: 0.22, N: 0 },
} as const

/** Privileges Required weighs more when the scope changes. */
const PR_WEIGHTS = {
	U: { N: 0.85, L: 0.62, H: 0.27 },
	C: { N: 0.85, L: 0.68, H: 0.5 },
} as const

const pick = <T extends Record<string, number>>(table: T, key: string | undefined): number | undefined =>
	key !== undefined && Rec.has(table, key) ? table[key] : undefined

/** CVSS 3.1 Roundup: the smallest one-decimal number at or above the input, free of float noise. */
const roundUp = (value: number): number => {
	const scaled = Num.round(Num.multiply(value, 100000), 0)
	return Num.remainder(scaled, 10000) === 0
		? Num.divideUnsafe(scaled, 100000)
		: Num.divideUnsafe(Num.increment(floor(Num.divideUnsafe(scaled, 10000))), 10)
}

/** The base score of a `CVSS:3.x/...` vector, undefined for any other or malformed vector. */
export function cvss3BaseScore(vector: string): number | undefined {
	const [prefix, ...parts] = Str.split("/")(Str.trim(vector))
	if (prefix !== "CVSS:3.0" && prefix !== "CVSS:3.1") return undefined
	const metrics = new Map(
		Arr.flatMap(parts, (part) => {
			const [key, value] = Str.split(":")(part)
			return key === undefined || value === undefined ? [] : [[key, value] as const]
		}),
	)
	const scope = metrics.get("S")
	if (scope !== "U" && scope !== "C") return undefined
	const av = pick(WEIGHTS.AV, metrics.get("AV"))
	const ac = pick(WEIGHTS.AC, metrics.get("AC"))
	const pr = pick(PR_WEIGHTS[scope], metrics.get("PR"))
	const ui = pick(WEIGHTS.UI, metrics.get("UI"))
	const c = pick(WEIGHTS.CIA, metrics.get("C"))
	const i = pick(WEIGHTS.CIA, metrics.get("I"))
	const a = pick(WEIGHTS.CIA, metrics.get("A"))
	if (
		av === undefined ||
		ac === undefined ||
		pr === undefined ||
		ui === undefined ||
		c === undefined ||
		i === undefined ||
		a === undefined
	)
		return undefined
	const iss = Num.subtract(
		1,
		Num.multiply(Num.multiply(Num.subtract(1, c), Num.subtract(1, i)), Num.subtract(1, a)),
	)
	const impact =
		scope === "U"
			? Num.multiply(6.42, iss)
			: Num.subtract(
					Num.multiply(7.52, Num.subtract(iss, 0.029)),
					Num.multiply(3.25, Num.subtract(iss, 0.02) ** 15),
				)
	if (impact <= 0) return 0
	const exploitability = Num.multiply(Num.multiply(Num.multiply(Num.multiply(8.22, av), ac), pr), ui)
	return scope === "U"
		? roundUp(Num.ReducerMin.combine(Num.sum(impact, exploitability), 10))
		: roundUp(Num.ReducerMin.combine(Num.multiply(1.08, Num.sum(impact, exploitability)), 10))
}

/** The qualitative rating of a base score (CVSS 3.1 table 14); a score of 0 rates low. */
export function severityOfScore(score: number): Exclude<AdvisorySeverity, "unknown"> {
	if (score >= 9) return "critical"
	if (score >= 7) return "high"
	if (score >= 4) return "medium"
	return "low"
}
