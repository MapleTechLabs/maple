// The model for `print.oracle.test.ts`. It states PromQL's grouping and spelling rules from the
// Prometheus docs and imports no runtime code from production.
import { Number as Num } from "effect"
import type { BinaryOp, Expr } from "./ast"

/**
 * Prometheus' binary precedence, loosest first (docs, Operators: "Binary operator precedence").
 * A unary operator binds as `*` (`unary_op expr %prec MUL` in Prometheus' grammar).
 */
const BINDING = {
	or: 1,
	and: 2,
	unless: 2,
	"==": 3,
	"!=": 3,
	">": 3,
	"<": 3,
	">=": 3,
	"<=": 3,
	"+": 4,
	"-": 4,
	"*": 5,
	"/": 5,
	"%": 5,
	atan2: 5,
	"^": 6,
} satisfies Record<BinaryOp, number>

const isNegativeLiteral = (e: Expr): boolean =>
	e.type === "NumberLiteral" && (e.value < 0 || Object.is(e.value, -0))

const paren = (expr: Expr): Expr => ({ type: "Paren", expr })

/**
 * The tree a query reads back as when it is written with no parentheses beyond those the grammar
 * needs: a sign folds into a number literal ("-1" is a literal), and an operand that the
 * precedence or associativity of its parent would regroup sits in parentheses.
 */
export const canonical = (e: Expr): Expr => {
	switch (e.type) {
		case "NumberLiteral":
		case "StringLiteral":
		case "VectorSelector":
		case "MatrixSelector":
			return e
		case "Paren":
			return paren(canonical(e.expr))
		case "Unary": {
			const inner = canonical(e.expr)
			if (inner.type === "NumberLiteral")
				return { type: "NumberLiteral", value: e.op === "-" ? -inner.value : inner.value }
			// The operand of a sign extends over `^` only.
			const loose = inner.type === "Binary" && inner.op !== "^"
			return { type: "Unary", op: e.op, expr: loose ? paren(inner) : inner }
		}
		case "Binary": {
			const lhs = canonical(e.lhs)
			const rhs = canonical(e.rhs)
			const own = BINDING[e.op]
			const right = e.op === "^"
			// `^` is right-associative, every other operator left-associative; `-a ^ b` is `-(a ^ b)`.
			const lhsRegroups =
				(lhs.type === "Binary" && (BINDING[lhs.op] < own || (BINDING[lhs.op] === own && right))) ||
				(right && (lhs.type === "Unary" || isNegativeLiteral(lhs)))
			const rhsRegroups =
				rhs.type === "Binary" && (BINDING[rhs.op] < own || (BINDING[rhs.op] === own && !right))
			return {
				...e,
				lhs: lhsRegroups ? paren(lhs) : lhs,
				rhs: rhsRegroups ? paren(rhs) : rhs,
			}
		}
		case "Subquery": {
			// `a + b[5m:]` is `a + (b[5m:])`: the range binds to the nearest operand.
			const inner = canonical(e.expr)
			const operator = inner.type === "Binary" || inner.type === "Unary"
			return { ...e, expr: operator ? paren(inner) : inner }
		}
		case "Call":
			return { ...e, args: e.args.map(canonical) }
		case "Aggregate":
			return {
				...e,
				expr: canonical(e.expr),
				param: e.param === undefined ? undefined : canonical(e.param),
			}
	}
}

/** The same tree with every parenthesis removed. */
export const withoutParens = (e: Expr): Expr => {
	switch (e.type) {
		case "NumberLiteral":
		case "StringLiteral":
		case "VectorSelector":
		case "MatrixSelector":
			return e
		case "Paren":
			return withoutParens(e.expr)
		case "Unary":
			return { ...e, expr: withoutParens(e.expr) }
		case "Binary":
			return { ...e, lhs: withoutParens(e.lhs), rhs: withoutParens(e.rhs) }
		case "Subquery":
			return { ...e, expr: withoutParens(e.expr) }
		case "Call":
			return { ...e, args: e.args.map(withoutParens) }
		case "Aggregate":
			return {
				...e,
				expr: withoutParens(e.expr),
				param: e.param === undefined ? undefined : withoutParens(e.param),
			}
	}
}

/** Go's math.Round: halves away from zero; the int64 it feeds has no -0. */
export const goRound = (x: number): number => {
	const whole = Math.trunc(x)
	return Num.sum(Math.abs(Num.subtract(x, whole)) >= 0.5 ? Num.sum(whole, Num.sign(x)) : whole, 0)
}

/** `@ <seconds>` as Prometheus stores it: timestamp.FromFloatSeconds, whole milliseconds. */
export const atMs = (seconds: number): number => goRound(Num.multiply(seconds, 1000))

const UNITS: ReadonlyArray<readonly [string, number]> = [
	["y", 31_536_000_000],
	["w", 604_800_000],
	["d", 86_400_000],
	["h", 3_600_000],
	["m", 60_000],
	["s", 1000],
	["ms", 1],
]

const YEAR_MS = 31_536_000_000
const WEEK_MS = 604_800_000

/**
 * Prometheus' model.Duration.String: a whole number of years is "Ny", else a whole number of weeks
 * is "Nw"; otherwise each unit from days down to milliseconds that the duration holds, largest
 * first, with its count. Zero is "0s"; a negative duration is "-" and its size.
 */
export const durationSpelling = (ms: number): string => {
	if (ms === 0) return "0s"
	if (ms < 0) return `-${durationSpelling(-ms)}`
	if (Num.remainder(ms, YEAR_MS) === 0) return `${Num.divideUnsafe(ms, YEAR_MS)}y`
	if (Num.remainder(ms, WEEK_MS) === 0) return `${Num.divideUnsafe(ms, WEEK_MS)}w`
	const parts = UNITS.filter(([unit]) => unit !== "y" && unit !== "w").reduce<{
		rest: number
		out: string
	}>(
		(acc, [unit, size]) => {
			const count = Math.floor(Num.divideUnsafe(acc.rest, size))
			return count === 0
				? acc
				: {
						rest: Num.subtract(acc.rest, Num.multiply(count, size)),
						out: `${acc.out}${count}${unit}`,
					}
		},
		{ rest: ms, out: "" },
	)
	return parts.out
}

/** A unit-form duration's length: the sum of its parts (docs, Time durations). */
export const durationValue = (parts: ReadonlyArray<readonly [number, string]>): number =>
	parts.reduce(
		(sum, [count, unit]) => Num.sum(sum, Num.multiply(count, UNITS.find(([u]) => u === unit)?.[1] ?? 0)),
		0,
	)

/** Go's time.Duration is int64 nanoseconds: Prometheus refuses a longer duration. */
export const MAX_DURATION_MS = 9_223_372_036_854

/** A legacy metric name (docs, Data model: `[a-zA-Z_:][a-zA-Z0-9_:]*`). */
const METRIC_IDENTIFIER = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/

/** PromQL's keywords and number words, which the lexer reads in any case. */
const KEYWORDS: ReadonlySet<string> = new Set([
	"and",
	"or",
	"unless",
	"atan2",
	"bool",
	"by",
	"without",
	"on",
	"ignoring",
	"group_left",
	"group_right",
	"offset",
	"start",
	"end",
	"inf",
	"nan",
	"sum",
	"avg",
	"min",
	"max",
	"count",
	"group",
	"stddev",
	"stdvar",
	"topk",
	"bottomk",
	"quantile",
	"count_values",
	"limitk",
	"limit_ratio",
])

/**
 * Whether print writes a metric name bare: a legacy identifier that reads as no keyword, number
 * or function. Any other name is quoted inside the braces.
 */
export const bareMetricName = (name: string, functions: ReadonlySet<string>): boolean =>
	METRIC_IDENTIFIER.test(name) && !KEYWORDS.has(name.toLowerCase()) && !functions.has(name.toLowerCase())
