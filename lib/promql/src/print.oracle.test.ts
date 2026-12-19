/**
 * This oracle owns `print`'s promise that its query reads back as the tree it was given, checked on
 * what `parse` makes of `print(expr)` and on printing that again, plus the spelling of names, clauses,
 * `@` times and durations. It owns `src/print.ts`, and `formatDuration`, `parseDurationMs` and
 * `roundHalfAway` in `literals.ts`.
 *
 * ```ts
 * parse(print(parse(q)))         // → parse(q), for every query q that parses
 * print(parse(print(expr)))      // → print(expr)
 * parse(print(withoutParens(e))) // → e with parentheses exactly where precedence needs them
 * print({ name: "sum", ... })    // → '{"sum"}': a keyword, number word or function name stays quoted
 * print(sum by () (x))           // → "sum (x)": no clause the tree leaves unset
 * parse("up @ -0.0004")          // → @ time 0 ms: whole milliseconds, halves away from zero
 * formatDuration(5_400_000)      // → "1h30m", and parseDurationMs("1h30m") → 5_400_000
 * ```
 *
 * `{job="api", __name__="up"}` parses to the selector named `up` with its matchers in the order
 * written. Printed as `up{job="api"}`, it reads back with `__name__` first: same series, other tree.
 * And `@ 4492914328726.027` parses to 4492914328726028 ms, which prints as `@ 4492914328726.028`,
 * one millisecond later once read back.
 *
 * Three parts decide every answer. The grouping: Prometheus' binary precedence (`^` above `*, /, %,
 * atan2`, above `+, -`, above comparisons, above `and, unless`, above `or`; `^` right-associative,
 * the rest left), a sign binding as `*` and folding into a number literal, and a range or subquery
 * binding to its nearest operand. The spelling: names and strings quoted where a bare form would
 * read as something else, durations in Prometheus' canonical units, `@` times in seconds. The image:
 * the trees `parse` produces, whose label names are already in the underscore form, whose `@`
 * times are whole milliseconds of some float of seconds, and whose matching clause is gone next to
 * a scalar.
 *
 * The laws. For every tree `parse` can produce, `parse(print(e))` is `e` exactly and printing it
 * again gives the same text ("Parsing the output yields the same AST", `print`'s JSDoc; the
 * "round-trips through print" test). For every such tree with all its parentheses removed, the
 * reparse has parentheses exactly where the grouping needs them, no more ("parenthesized only where
 * precedence or associativity would regroup it", `operand`'s JSDoc), and a sign on a number folds in.
 * A metric name that is a keyword, number word or function name is quoted (`reserved`'s JSDoc); a
 * label name is bare exactly when it is a legacy name (docs, Data model). Print writes each clause
 * the tree sets once and none it leaves unset (the spellings `parser.test.ts` pins). An `@` time
 * reads as whole milliseconds, halves away from zero, never -0 (`at()`'s comment). A
 * duration prints in canonical units and parses back to its milliseconds (`formatDuration`'s JSDoc),
 * and a unit duration parses only with its units largest first, each once, within Go's int64
 * nanoseconds (docs, Time durations). A caller of `format_query` sees a query that means something
 * else, or that no longer parses.
 *
 * The model (`print.oracle-model.ts`) states the grouping and spelling rules without production
 * code. Histories are typed trees of depth three over every node kind: selectors with every matcher
 * operator, names that collide with keywords or need quotes, strings with quotes, backslashes,
 * controls and astral characters, all binary operators with `bool`, `on`, `ignoring`, `group_left`
 * and `group_right`, every aggregation and every function `parse` knows with each valid arity,
 * subqueries, offsets, `@ start()`, `@ end()` and `@` times up to 2^53 ms, and numbers including
 * NaN, the infinities and -0. The driver records what `parse` returns, or its error, and the check
 * compares whole trees, where -0 differs from 0.
 *
 * Limits: a string holding a lone surrogate is left out (no UTF-8 query carries one); function names
 * as metric names are generated in lower case only; `parseDurationMs`' plain-number form is checked
 * on integers, three-digit fractions below 2^20 seconds, hex, octal and exponents, where the exact
 * decimal and Go's float reading agree.
 */
import { Array as Arr, Number as Num, Order, Result } from "effect"
import { Gen, Oracle } from "@maple/oracle"
import type {
	AggregateOp,
	AtModifier,
	BinaryOp,
	Expr,
	LabelMatcher,
	MatchOp,
	ValueType,
	VectorMatching,
	VectorSelector,
} from "./ast"
import { FUNCTIONS, functionSignature, type FunctionSignature } from "./functions"
import { formatDuration, parseDurationMs } from "./literals"
import { parse } from "./parser"
import { print } from "./print"
import {
	MAX_DURATION_MS,
	atMs,
	bareMetricName,
	canonical,
	durationSpelling,
	durationValue,
	withoutParens,
} from "./print.oracle-model"

// ---- histories ----

type RawAt =
	| { readonly kind: "none" }
	| { readonly kind: "start" }
	| { readonly kind: "end" }
	| { readonly kind: "time"; readonly seconds: number }
interface RawSelector {
	readonly k: "sel"
	readonly metric: string | null
	readonly before: ReadonlyArray<LabelMatcher>
	readonly anchor: LabelMatcher
	readonly after: ReadonlyArray<LabelMatcher>
	readonly offsetMs: number
	readonly at: RawAt
}
interface RawMatching {
	readonly on: boolean
	readonly card: "one-to-one" | "many-to-one" | "one-to-many"
	readonly labels: ReadonlyArray<string>
	readonly include: ReadonlyArray<string>
}
type Raw =
	| { readonly k: "num"; readonly value: number }
	| { readonly k: "str"; readonly value: string }
	| RawSelector
	| { readonly k: "matrix"; readonly sel: RawSelector; readonly rangeMs: number }
	| {
			readonly k: "sub"
			readonly expr: Raw
			readonly rangeMs: number
			readonly stepMs: number | null
			readonly offsetMs: number
			readonly at: RawAt
	  }
	| { readonly k: "call"; readonly func: string; readonly args: ReadonlyArray<Raw>; readonly count: number }
	| {
			readonly k: "agg"
			readonly op: AggregateOp
			readonly scalar: Raw
			readonly label: Raw
			readonly expr: Raw
			readonly grouping: ReadonlyArray<string>
			readonly without: boolean
	  }
	| {
			readonly k: "bin"
			readonly op: BinaryOp
			readonly lhs: Raw
			readonly rhs: Raw
			readonly bool: boolean
			readonly matching: RawMatching | null
	  }
	| { readonly k: "unary"; readonly op: "-" | "+"; readonly expr: Raw }
	| { readonly k: "paren"; readonly expr: Raw }

const MAX_SAFE_SECONDS = 9_007_199_254_740
const ODD_STRINGS = [
	"",
	"x",
	"up",
	"a.b",
	'q"uote',
	"back\\slash",
	"it's",
	"`tick`",
	"tab\tnl\n",
	"\u0000\u0007\u001b",
	"\u007f\u0085",
	"  ",
	"﻿bom",
	"é",
	"😀",
	"$1",
] as const
const METRIC_NAMES = [
	"up",
	"http_requests_total",
	"a:b",
	"_x",
	"sum",
	"Sum",
	"count_values",
	"BOOL",
	"on",
	"Offset",
	"group_left",
	"inf",
	"NaN",
	"Infinity",
	"rate",
	"label_replace",
	"info",
	"start",
	"end",
	"fill",
	"by",
	"and",
	"a.b",
	"1x",
	"",
	"a b",
	'q"',
	"é",
] as const
// Label names as `parse` leaves them: the underscore form, keywords included.
const LABEL_NAMES = [
	"job",
	"le",
	"__name__",
	"on",
	"bool",
	"offset",
	"by",
	"inf",
	"NaN",
	"sum",
	"group_left",
	"",
	"_",
	"a1",
] as const
const REGEXES = [".*", ".+", "a|b", "(?i)get", "[[:alpha:]]+", "", "x", "\\d+", "é.*", "a\\.b", 'q"'] as const

const stringValue = Gen.oneOf(Gen.pick(ODD_STRINGS), Gen.unicodeText(6))
const labelName = Gen.pick(LABEL_NAMES)
const metricName = Gen.pick(METRIC_NAMES)
const matcher: Gen.Arbitrary<LabelMatcher> = Gen.oneOf(
	Gen.all({
		name: labelName,
		op: Gen.pick(["=", "!="]),
		value: Gen.oneOf(stringValue, metricName),
	}),
	Gen.all({
		name: labelName,
		op: Gen.pick(["=~", "!~"]),
		value: Gen.pick(REGEXES),
	}),
)
// A selector needs one matcher that does not match the empty string.
const anchor: Gen.Arbitrary<LabelMatcher> = Gen.oneOf(
	Gen.all({
		name: labelName,
		op: Gen.Constant<MatchOp>("="),
		value: Gen.pick(["x", "up", "a.b", 'q"', "é"]),
	}),
	Gen.all({ name: labelName, op: Gen.Constant<MatchOp>("!="), value: Gen.Constant("") }),
	Gen.all({ name: labelName, op: Gen.Constant<MatchOp>("=~"), value: Gen.pick([".+", "a|b"]) }),
)
const durationMs = Gen.oneOf(
	Gen.pick([1, 1000, 60_000, 90_000, 300_000, 3_600_000, 86_400_000, 604_800_000, 31_536_000_000]),
	Gen.int(1, MAX_DURATION_MS),
)
const offsetMs = Gen.oneOf(Gen.Constant(0), Gen.int(-MAX_DURATION_MS, MAX_DURATION_MS))
const at: Gen.Arbitrary<RawAt> = Gen.oneOf(
	Gen.all({ kind: Gen.Constant<"none">("none") }),
	Gen.all({ kind: Gen.Constant<"start">("start") }),
	Gen.all({ kind: Gen.Constant<"end">("end") }),
	Gen.all({
		kind: Gen.Constant<"time">("time"),
		seconds: Gen.oneOf(
			Gen.int(-2_000_000_000, 2_000_000_000),
			Gen.between(-MAX_SAFE_SECONDS, MAX_SAFE_SECONDS),
		),
	}),
)
const selector: Gen.Arbitrary<RawSelector> = Gen.all({
	k: Gen.Constant<"sel">("sel"),
	metric: Gen.option(metricName),
	before: Gen.array(matcher, { maxLength: 2 }),
	anchor,
	after: Gen.array(matcher, { maxLength: 2 }),
	offsetMs,
	at,
})
// NaN, the infinities and both zeros get their own branch: Gen.number rarely makes them.
const number = Gen.oneOf(Gen.int(-1000, 1000), Gen.number, Gen.pick([Number.NaN, Infinity, -Infinity, 0, -0]))

const ARITHMETIC: ReadonlyArray<BinaryOp> = ["+", "-", "*", "/", "%", "^", "atan2"]
const COMPARISON: ReadonlyArray<BinaryOp> = ["==", "!=", ">", "<", ">=", "<="]
const SET: ReadonlyArray<BinaryOp> = ["and", "or", "unless"]
const AGGREGATES: ReadonlyArray<AggregateOp> = [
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
]
/** Argument positions that name a label, which `parse` escapes to the underscore form. */
const LABEL_ARGS = new Map<string, (index: number) => boolean>([
	["label_replace", (i) => i === 1 || i === 3],
	["label_join", (i) => i === 1 || i >= 3],
	["sort_by_label", (i) => i >= 1],
	["sort_by_label_desc", (i) => i >= 1],
])
const CALLS = Object.entries(FUNCTIONS)
const arity = (s: FunctionSignature) => ({
	min: s.optional === -1 ? s.args.length - 1 : s.args.length - s.optional,
	max: s.optional === -1 ? s.args.length + 1 : s.args.length,
})

type Branches = Record<ValueType | "label", Gen.Arbitrary<Raw>>
const branches = (depth: number): Branches => {
	const leaves = {
		scalar: Gen.all({ k: Gen.Constant("num"), value: number }),
		vector: selector,
		matrix: Gen.all({ k: Gen.Constant("matrix"), sel: selector, rangeMs: durationMs }),
		string: Gen.all({ k: Gen.Constant("str"), value: stringValue }),
		label: Gen.all({ k: Gen.Constant("str"), value: labelName }),
	}
	if (depth === 0) return leaves
	const child = branches(depth - 1)
	const of = (type: keyof Branches) => child[type]
	const unary = (type: ValueType) =>
		Gen.all({
			k: Gen.Constant<"unary">("unary"),
			op: Gen.pick(["-", "+"]),
			expr: of(type),
		})
	const parenOf = (arb: Gen.Arbitrary<Raw>) => Gen.all({ k: Gen.Constant<"paren">("paren"), expr: arb })
	const matching = Gen.option(
		Gen.all({
			on: Gen.boolean,
			card: Gen.pick(["one-to-one", "many-to-one", "one-to-many"]),
			labels: Gen.array(labelName, { maxLength: 2 }),
			include: Gen.array(labelName, { maxLength: 2 }),
		}),
	)
	const binary = (ops: ReadonlyArray<BinaryOp>, lhs: ValueType, rhs: ValueType) =>
		Gen.all({
			k: Gen.Constant<"bin">("bin"),
			op: Gen.pick(ops),
			lhs: of(lhs),
			rhs: of(rhs),
			bool: Gen.boolean,
			matching,
		})
	const argOf = (func: string, index: number, type: ValueType): Gen.Arbitrary<Raw> =>
		type === "string" && (LABEL_ARGS.get(func)?.(index) ?? false) ? of("label") : of(type)
	const calls = (returns: ValueType) =>
		CALLS.filter(([, s]) => s.returns === returns).map(([func, s]) => {
			const { min, max } = arity(s)
			const types = Array.from(
				{ length: max },
				(_, i) => s.args[Num.ReducerMin.combine(i, s.args.length - 1)] ?? "vector",
			)
			return Gen.all({
				k: Gen.Constant<"call">("call"),
				func: Gen.Constant(func),
				args: Gen.all(types.map((type, i) => argOf(func, i, type))),
				count: Gen.int(min, max),
			})
		})
	// All functions share one branch, so operators, signs and aggregations are not drowned out by them.
	const anyCall = (returns: ValueType) => {
		const all: ReadonlyArray<Gen.Arbitrary<Raw>> = calls(returns)
		return Arr.isReadonlyArrayNonEmpty(all) ? [Gen.oneOf(...all)] : []
	}
	return {
		scalar: Gen.oneOf(
			leaves.scalar,
			binary([...ARITHMETIC, ...COMPARISON], "scalar", "scalar"),
			unary("scalar"),
			// `-(1)`: the parentheses keep the sign out of the literal, so the bare tree carries a sign on a number.
			Gen.all({
				k: Gen.Constant<"unary">("unary"),
				op: Gen.pick(["-", "+"]),
				expr: parenOf(leaves.scalar),
			}),
			parenOf(of("scalar")),
			...anyCall("scalar"),
		),
		vector: Gen.oneOf(
			selector,
			binary([...ARITHMETIC, ...COMPARISON, ...SET], "vector", "vector"),
			binary([...ARITHMETIC, ...COMPARISON], "vector", "scalar"),
			binary([...ARITHMETIC, ...COMPARISON], "scalar", "vector"),
			unary("vector"),
			parenOf(of("vector")),
			Gen.all({
				k: Gen.Constant<"agg">("agg"),
				op: Gen.pick(AGGREGATES),
				scalar: of("scalar"),
				label: of("label"),
				expr: of("vector"),
				grouping: Gen.array(labelName, { maxLength: 3 }),
				without: Gen.boolean,
			}),
			...anyCall("vector"),
		),
		matrix: Gen.oneOf(
			leaves.matrix,
			Gen.all({
				k: Gen.Constant<"sub">("sub"),
				expr: of("vector"),
				rangeMs: durationMs,
				stepMs: Gen.option(durationMs),
				offsetMs,
				at,
			}),
			parenOf(of("matrix")),
		),
		string: Gen.oneOf(leaves.string, parenOf(of("string"))),
		label: Gen.oneOf(leaves.label, parenOf(of("label"))),
	}
}
const raw = branches(3)

// ---- plan ----

const SET_OPS: ReadonlySet<string> = new Set(SET)
const COMPARISON_OPS: ReadonlySet<string> = new Set(COMPARISON)
const PARAM_SCALAR: ReadonlySet<string> = new Set(["topk", "bottomk", "quantile", "limitk", "limit_ratio"])

const toAt = (a: RawAt): AtModifier | undefined =>
	a.kind === "none"
		? undefined
		: a.kind === "time"
			? { kind: "time", timeMs: atMs(a.seconds) }
			: { kind: a.kind }

const toSelector = (s: RawSelector): VectorSelector => {
	const matchers: ReadonlyArray<LabelMatcher> = [
		...(s.metric === null ? [] : [{ name: "__name__", op: "=" as const, value: s.metric }]),
		...[...s.before, s.anchor, ...s.after].map((matcher) => ({ ...matcher })),
	]
	// The first `__name__` matcher names the metric when it is an equality.
	const first = matchers.find((m) => m.name === "__name__")
	return {
		type: "VectorSelector",
		name: first?.op === "=" ? first.value : undefined,
		matchers,
		offsetMs: s.offsetMs,
		at: toAt(s.at),
	}
}

const isScalar = (e: Expr): boolean => {
	switch (e.type) {
		case "NumberLiteral":
			return true
		case "Paren":
		case "Unary":
			return isScalar(e.expr)
		case "Call":
			return functionSignature(e.func)?.returns === "scalar"
		case "Binary":
			return isScalar(e.lhs) && isScalar(e.rhs)
		default:
			return false
	}
}

/**
 * The tree a history names, as `parse` would build it: legal types, `bool` only on comparisons (and
 * on every comparison of two scalars), no matching next to a scalar, no grouping for set operators,
 * and no label in both `on(...)` and the group list.
 */
const toExpr = (r: Raw): Expr => {
	switch (r.k) {
		case "num":
			return { type: "NumberLiteral", value: r.value }
		case "str":
			return { type: "StringLiteral", value: r.value }
		case "sel":
			return toSelector(r)
		case "matrix":
			return { type: "MatrixSelector", vector: toSelector(r.sel), rangeMs: r.rangeMs }
		case "sub":
			return {
				type: "Subquery",
				expr: toExpr(r.expr),
				rangeMs: r.rangeMs,
				stepMs: r.stepMs ?? undefined,
				offsetMs: r.offsetMs,
				at: toAt(r.at),
			}
		case "call":
			return { type: "Call", func: r.func, args: r.args.slice(0, r.count).map(toExpr) }
		case "agg":
			return {
				type: "Aggregate",
				op: r.op,
				expr: toExpr(r.expr),
				param:
					r.op === "count_values"
						? toExpr(r.label)
						: PARAM_SCALAR.has(r.op)
							? toExpr(r.scalar)
							: undefined,
				grouping: r.grouping,
				without: r.without,
			}
		case "unary":
			return { type: "Unary", op: r.op, expr: toExpr(r.expr) }
		case "paren":
			return { type: "Paren", expr: toExpr(r.expr) }
		case "bin": {
			const lhs = toExpr(r.lhs)
			const rhs = toExpr(r.rhs)
			const m = r.matching
			const card = m === null || SET_OPS.has(r.op) ? "one-to-one" : m.card
			const matching: VectorMatching | undefined =
				m === null || isScalar(lhs) || isScalar(rhs)
					? undefined
					: {
							card,
							on: m.on,
							labels: m.labels,
							include:
								card === "one-to-one"
									? []
									: m.include.filter((l) => !m.on || !m.labels.includes(l)),
						}
			return {
				type: "Binary",
				op: r.op,
				lhs,
				rhs,
				returnBool: COMPARISON_OPS.has(r.op) && (r.bool || (isScalar(lhs) && isScalar(rhs))),
				matching,
			}
		}
	}
}

interface Plan {
	/** A tree `parse` can produce: the history's own parentheses plus those the grouping needs. */
	readonly expr: Expr
	/** The same tree with every parenthesis removed. */
	readonly bare: Expr
}

const resolve = (history: Raw): Plan => {
	const expr = canonical(toExpr(history))
	return { expr, bare: withoutParens(expr) }
}

// ---- driver ----

const parsed = (query: string) => {
	const result = parse(query)
	return Result.isSuccess(result) ? { expr: result.success } : { error: result.failure.message }
}

const errorData = (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) })

/** Prints a tree, parses the text and prints the reparse, recording each answer or error. */
type Observe = (
	checkpoint: string,
	value: string | null | ReturnType<typeof parsed> | { readonly error: string },
) => void

const roundTrip = (printer: typeof print, expr: Expr, observe: Observe, prefix: string) => {
	try {
		const text = printer(expr)
		observe(`${prefix}print`, text)
		const back = parsed(text)
		observe(`${prefix}reparse`, back)
		observe(`${prefix}reprint`, "expr" in back ? printer(back.expr) : null)
	} catch (error) {
		observe(`${prefix}print`, errorData(error))
	}
}

const driverWith = (printer: typeof print) => (plan: Plan, observe: Observe) => {
	roundTrip(printer, plan.expr, observe, "")
	roundTrip(printer, plan.bare, observe, "bare ")
}
const driver = driverWith(print)

// ---- planted mutants: print fed a tree changed by one natural slip ----

/** The tree with `f` applied to every node, children first. */
const mapTree = (e: Expr, f: (e: Expr) => Expr): Expr => {
	const go = (x: Expr) => mapTree(x, f)
	switch (e.type) {
		case "NumberLiteral":
		case "StringLiteral":
		case "VectorSelector":
		case "MatrixSelector":
			return f(e)
		case "Paren":
		case "Unary":
		case "Subquery":
			return f({ ...e, expr: go(e.expr) })
		case "Binary":
			return f({ ...e, lhs: go(e.lhs), rhs: go(e.rhs) })
		case "Call":
			return f({ ...e, args: e.args.map(go) })
		case "Aggregate":
			return f({ ...e, expr: go(e.expr), param: e.param === undefined ? undefined : go(e.param) })
	}
}
const sortedMatchers = (s: VectorSelector): VectorSelector => ({
	...s,
	matchers: Arr.sort(
		s.matchers,
		Order.mapInput(Order.String, (m: LabelMatcher) => m.name),
	),
})
const printMutant = (name: string, change: (e: Expr) => Expr) => ({
	name,
	run: Oracle.trace(driverWith((e) => print(mapTree(e, change)))),
})
const roundTripMutants = [
	printMutant("matchers sorted for stable output", (e) =>
		e.type === "VectorSelector"
			? sortedMatchers(e)
			: e.type === "MatrixSelector"
				? { ...e, vector: sortedMatchers(e.vector) }
				: e,
	),
	printMutant("the tree's own parentheses dropped", (e) => (e.type === "Paren" ? e.expr : e)),
]
const groupingMutants = [
	printMutant("every operator operand parenthesized", (e) =>
		e.type === "Binary"
			? {
					...e,
					lhs: e.lhs.type === "Binary" ? { type: "Paren", expr: e.lhs } : e.lhs,
					rhs: e.rhs.type === "Binary" ? { type: "Paren", expr: e.rhs } : e.rhs,
				}
			: e,
	),
]

// ---- reach ----

const nodes = (e: Expr): ReadonlyArray<Expr> => {
	switch (e.type) {
		case "NumberLiteral":
		case "StringLiteral":
		case "VectorSelector":
			return [e]
		case "MatrixSelector":
			return [e, e.vector]
		case "Paren":
		case "Unary":
		case "Subquery":
			return [e, ...nodes(e.expr)]
		case "Call":
			return [e, ...e.args.flatMap(nodes)]
		case "Aggregate":
			return [e, ...nodes(e.expr), ...(e.param === undefined ? [] : nodes(e.param))]
		case "Binary":
			return [e, ...nodes(e.lhs), ...nodes(e.rhs)]
	}
}

const selectorsOf = (e: Expr): ReadonlyArray<VectorSelector> =>
	nodes(e).flatMap((n) => (n.type === "VectorSelector" ? [n] : []))
const nameMatchers = (s: VectorSelector) => s.matchers.filter((m) => m.name === "__name__")
/** A selector print may spell with its metric name up front: one name matcher, and it is first. */
const nameFirst = (s: VectorSelector) =>
	s.name !== undefined && nameMatchers(s).length === 1 && s.matchers[0]?.name === "__name__"

const FUNCTION_NAMES: ReadonlySet<string> = new Set(Object.keys(FUNCTIONS))
const TWO_POW_51 = 2 ** 51

const reached = (plan: Plan): Array<string> => {
	const all = nodes(plan.expr)
	const bare = nodes(plan.bare)
	const selectors = selectorsOf(plan.expr)
	const states: Array<string> = []
	if (selectors.some((s) => s.name !== undefined && nameMatchers(s).length === 1 && !nameFirst(s)))
		states.push("name matcher after another matcher")
	if (selectors.some((s) => nameMatchers(s).length > 1)) states.push("two name matchers")
	if (selectors.some((s) => nameFirst(s) && !bareMetricName(s.name ?? "", FUNCTION_NAMES)))
		states.push("quoted metric name")
	if (
		all.some(
			(e) =>
				(e.type === "VectorSelector" || e.type === "Subquery") &&
				e.at?.kind === "time" &&
				Math.abs(e.at.timeMs) >= TWO_POW_51,
		)
	)
		states.push("@ time past 2^51 ms")
	if (selectors.some((s) => s.at?.kind === "time" && s.at.timeMs === 0))
		states.push("@ time rounding to zero")
	if (bare.some((e) => e.type === "Unary" && e.expr.type === "NumberLiteral"))
		states.push("sign on a number")
	if (all.some((e) => e.type === "Binary" && e.op === "^" && e.lhs.type === "Paren"))
		states.push("parenthesized base of ^")
	if (bare.some((e) => e.type === "Binary" && e.rhs.type === "Binary" && e.rhs.op === e.op && e.op !== "^"))
		states.push("same operator on the right")
	if (bare.some((e) => e.type === "Subquery" && (e.expr.type === "Binary" || e.expr.type === "Unary")))
		states.push("subquery of an operator")
	if (all.some((e) => e.type === "Binary" && e.matching !== undefined && e.matching.card !== "one-to-one"))
		states.push("group modifier")
	if (all.some((e) => e.type === "NumberLiteral" && !Number.isFinite(e.value)))
		states.push("NaN or infinity")
	if (bare.some((e) => e.type === "Binary" && e.lhs.type === "Binary"))
		states.push("operator inside another")
	if (bare.some((e) => e.type === "Binary" && e.op === "-" && e.lhs.type === "Binary" && e.lhs.op === "+"))
		states.push("same level on the left")
	if (
		bare.some(
			(e) =>
				e.type === "Binary" &&
				e.op === "^" &&
				e.lhs.type === "NumberLiteral" &&
				Math.abs(e.lhs.value) === 0,
		)
	)
		states.push("zero base of ^")
	if (selectors.some((s) => s.matchers.length === 1 && nameFirst(s))) states.push("bare name alone")
	if (all.some((e) => e.type === "Aggregate" && e.param !== undefined))
		states.push("aggregation with a parameter")
	return states
}

// ---- constructed histories ----

const sel = (s: Partial<RawSelector>): RawSelector => ({
	k: "sel",
	metric: null,
	before: [],
	anchor: { name: "job", op: "=", value: "x" },
	after: [],
	offsetMs: 0,
	at: { kind: "none" },
	...s,
})
const bin = (op: BinaryOp, lhs: Raw, rhs: Raw, matching: RawMatching | null = null): Raw => ({
	k: "bin",
	op,
	lhs,
	rhs,
	bool: false,
	matching,
})
const num = (value: number): Raw => ({ k: "num", value })

const LADDER: ReadonlyArray<BinaryOp> = ["or", "and", "==", "+", "*", "^"]

const constructed: ReadonlyArray<{ name: string; enters: string[]; history: Raw }> = [
	{
		name: "name matcher after another matcher",
		enters: ["name matcher after another matcher"],
		// `{job="x", __name__="up"}`
		history: sel({
			before: [{ name: "job", op: "=", value: "x" }],
			anchor: { name: "__name__", op: "=", value: "up" },
		}),
	},
	{
		name: "two name matchers",
		enters: ["two name matchers"],
		history: sel({ metric: "a.b", anchor: { name: "__name__", op: "=~", value: "a|b" } }),
	},
	{
		name: "quoted metric name",
		enters: ["quoted metric name"],
		history: bin("+", sel({ metric: "Sum" }), sel({ metric: "on" })),
	},
	{
		name: "@ time past 2^51 ms",
		enters: ["@ time past 2^51 ms"],
		// Parses from `@ 4492914328726.027` as 4492914328726028 ms.
		history: sel({ metric: "up", at: { kind: "time", seconds: 4_492_914_328_726.027 } }),
	},
	{
		name: "@ time rounding to zero",
		enters: ["@ time rounding to zero"],
		// `@ -0.0004` is 0 ms, never -0.
		history: sel({ metric: "up", at: { kind: "time", seconds: -0.0004 } }),
	},
	{
		name: "sign on a number",
		enters: ["sign on a number", "parenthesized base of ^", "NaN or infinity"],
		// `-(2) ^ -Inf`: without parentheses the sign folds into the literal, which then needs them.
		history: bin(
			"^",
			{ k: "unary", op: "-", expr: { k: "paren", expr: num(2) } },
			num(Number.NEGATIVE_INFINITY),
		),
	},
	{
		name: "same operator on the right",
		enters: ["same operator on the right"],
		history: bin("-", sel({ metric: "up" }), {
			k: "paren",
			expr: bin("-", sel({ metric: "_x" }), sel({ metric: "a:b" })),
		}),
	},
	{
		name: "subquery of an operator",
		enters: ["subquery of an operator"],
		history: {
			k: "call",
			func: "max_over_time",
			args: [
				{
					k: "sub",
					expr: { k: "unary", op: "-", expr: sel({ metric: "up" }) },
					rangeMs: 3_600_000,
					stepMs: null,
					offsetMs: -60_000,
					at: { kind: "end" },
				},
			],
			count: 1,
		},
	},
	{
		name: "group modifier",
		enters: ["group modifier"],
		history: bin("/", sel({ metric: "up" }), sel({ metric: "_x" }), {
			on: true,
			card: "many-to-one",
			labels: ["job"],
			include: ["le", "job"],
		}),
	},
	{
		name: "same level on the left",
		enters: ["same level on the left", "operator inside another"],
		history: bin("-", bin("+", sel({ metric: "up" }), sel({ metric: "_x" })), sel({ metric: "a:b" })),
	},
	{
		name: "bare name alone",
		enters: ["bare name alone"],
		// `up`: no braces follow.
		history: sel({ anchor: { name: "__name__", op: "=", value: "up" } }),
	},
	{
		name: "special numbers",
		enters: ["NaN or infinity"],
		history: bin("+", num(Number.NaN), num(Number.POSITIVE_INFINITY)),
	},
	{
		name: "zero base of ^",
		enters: ["zero base of ^"],
		// `0 ^ 2 * (-0) ^ 2`: only the negative zero needs parentheses.
		history: bin("*", bin("^", num(0), num(2)), bin("^", { k: "paren", expr: num(-0) }, num(2))),
	},
	{
		name: "aggregation with a parameter",
		enters: ["aggregation with a parameter"],
		history: bin(
			"+",
			{
				k: "agg",
				op: "topk",
				scalar: num(3),
				label: { k: "str", value: "le" },
				expr: sel({ metric: "up" }),
				grouping: [],
				without: false,
			},
			{
				k: "agg",
				op: "count_values",
				scalar: num(1),
				label: { k: "str", value: "le" },
				expr: sel({ metric: "_x" }),
				grouping: [],
				without: true,
			},
		),
	},
	{
		name: "group_right",
		enters: ["group modifier"],
		history: bin("*", sel({ metric: "up" }), sel({ metric: "_x" }), {
			on: false,
			card: "one-to-many",
			labels: ["job"],
			include: ["le"],
		}),
	},
]

// Only the grouping law needs explicit examples at each precedence level.
const precedenceCases = [
	...LADDER.map((op) => ({
		name: `${op} under ^`,
		enters: ["operator inside another"],
		// Each operator as the base of `^`, where it needs parentheses.
		history: bin("^", bin(op, sel({ metric: "up" }), sel({ metric: "_x" })), sel({ metric: "a:b" })),
	})),
	...LADDER.map((op) => ({
		name: `${op} inside another operator`,
		enters: ["operator inside another"],
		// Each operator as the left operand of a looser one (of `and` for `or`), where no parentheses belong.
		history: bin(
			op === "or" ? "and" : "or",
			bin(op, sel({ metric: "up" }), sel({ metric: "_x" })),
			sel({ metric: "a:b" }),
		),
	})),
]

const STATES = constructed.flatMap((c) => c.enters).filter((s, i, all) => all.indexOf(s) === i)

const histories = {
	arbitrary: Gen.oneOf(raw.vector, raw.scalar, raw.matrix, raw.string),
	runs: 300,
	seed: 1,
	states: STATES,
	// Generated trees still reach these only now and then; their constructed edges reach them.
	constructedOnly: [
		"@ time past 2^51 ms",
		"parenthesized base of ^",
		"same operator on the right",
		"same level on the left",
		"bare name alone",
		"zero base of ^",
		"name matcher after another matcher",
	],
	constructed,
}

const withPrecedence = { ...histories, constructed: [...constructed, ...precedenceCases] }

const valueAt = (trace: ReadonlyArray<Oracle.Observation>, checkpoint: string) =>
	trace.find((o) => o.checkpoint === checkpoint)?.value

/** The trace with every observation at one checkpoint replaced by `value`. */
const replace = <T>(trace: ReadonlyArray<Oracle.Observation>, checkpoint: string, value: T) =>
	trace.map((o) => (o.checkpoint === checkpoint ? { ...o, value } : o))

Oracle.test({
	id: "print-round-trip",
	statement:
		"For every expression tree parse can produce, parse(print(e)) succeeds with e exactly (matcher order, -0, NaN and every parenthesis included), and printing that reparse gives print(e) again.",
	authority:
		'print.ts print JSDoc: "Print an expression as PromQL. Parsing the output yields the same AST."; parser.test.ts "round-trips through print"; parser.ts at(): "timestamp.FromFloatSeconds: whole milliseconds, halves away from zero".',
	limits: "Trees of depth three; strings without lone surrogates; @ times are those some float of seconds rounds to.",
	owns: ["src/print.ts"],
	histories,
	resolve,
	model: (plan) => ({ expr: plan.expr }),
	reached: (plan) => reached(plan),
	run: Oracle.trace(driver),
	check: (_plan, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.first(
			Oracle.differs("reparse / round trip", valueAt(trace, "reparse"), { expr: expected.expr }),
			Oracle.differs("reprint / fixed point", valueAt(trace, "reprint"), valueAt(trace, "print")),
		),
	mutants: roundTripMutants,
	calibrations: [
		{
			name: "a matcher dropped on the way back",
			label: "reparse / round trip",
			history: "two name matchers",
			corrupt: (trace, plan) =>
				replace(trace, "reparse", {
					expr:
						plan.expr.type === "VectorSelector"
							? { ...plan.expr, matchers: plan.expr.matchers.slice(1) }
							: plan.expr,
				}),
		},
	],
})

Oracle.test({
	id: "print-grouping",
	statement:
		"For every tree parse can produce, with all its parentheses removed, parse(print(bare)) is the tree with parentheses exactly where Prometheus' grouping needs them (an operand its parent's precedence or associativity would regroup, the base of ^ when it carries a sign, the body of a subquery that is an operator) and each sign on a number folded into the literal.",
	authority:
		'print.ts operand JSDoc: "A binary operand, parenthesized only where precedence or associativity would regroup it"; print.ts wrapped JSDoc; parser.test.ts "print keeps meaning"; Prometheus docs, Operators: binary operator precedence, "^" right-associative; parser.ts: "`-1` is a literal".',
	limits: "As print-round-trip.",
	owns: ["src/print.ts"],
	histories: withPrecedence,
	resolve,
	model: (plan) => ({ expr: canonical(plan.bare) }),
	reached: (plan) => reached(plan),
	run: Oracle.trace(driver),
	check: (_plan, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.differs("bare reparse / grouping", valueAt(trace, "bare reparse"), { expr: expected.expr }),
	mutants: groupingMutants,
	calibrations: [
		{
			name: "an extra pair of parentheses",
			history: "same operator on the right",
			corrupt: (trace, plan) =>
				replace(trace, "bare reparse", { expr: { type: "Paren", expr: canonical(plan.bare) } }),
		},
	],
})

/** Whether `print` wrote the selector's metric name bare, ahead of any braces. */
const spelledBare = (s: VectorSelector, name: string) => {
	const text = print({ ...s, offsetMs: 0, at: undefined })
	return name !== "" && text.startsWith(name) && /^(\{|$)/.test(text.slice(name.length))
}

Oracle.test({
	id: "print-metric-name",
	statement:
		"For every selector parse can produce whose only __name__ matcher is its first, print writes the metric name bare, ahead of any braces, exactly when it is a legacy metric identifier that is no PromQL keyword, aggregation or number word in any case and no function name; otherwise it writes the name quoted inside the braces.",
	authority:
		'print.ts reserved JSDoc: "Names that would read as a keyword, number or function if printed bare: keep them quoted"; Prometheus docs, Data model: metric names match [a-zA-Z_:][a-zA-Z0-9_:]*.',
	limits: "Function names are generated in lower case only.",
	owns: ["src/print.ts"],
	histories,
	resolve,
	model: (plan) =>
		selectorsOf(plan.expr)
			.filter(nameFirst)
			.map((s) => ({ name: s.name ?? "", bare: bareMetricName(s.name ?? "", FUNCTION_NAMES) })),
	reached: (plan) => reached(plan),
	run: Oracle.trace((plan: Plan, observe) => {
		for (const s of selectorsOf(plan.expr).filter(nameFirst)) {
			const name = s.name ?? ""
			observe("name", { name, bare: spelledBare(s, name) })
		}
	}),
	check: (_plan, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.differs(
			"name / name spelling",
			trace.filter((o) => o.checkpoint === "name").map((o) => o.value),
			expected,
		),
	calibrations: [
		{
			name: "a keyword printed bare",
			history: "quoted metric name",
			// Every name in this history needs quotes; the wrong answer writes the first one bare.
			corrupt: (trace, plan) => {
				const name = selectorsOf(plan.expr).find(nameFirst)?.name ?? ""
				return replace(trace, "name", { name, bare: true })
			},
		},
	],
})

const LEGACY_LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/
const UP: VectorSelector = {
	type: "VectorSelector",
	name: "up",
	matchers: [{ name: "__name__", op: "=", value: "up" }],
	offsetMs: 0,
	at: undefined,
}

/** Every label name a tree mentions outside its metric names: matchers, groupings and matching clauses. */
const labelNamesOf = (e: Expr): ReadonlyArray<string> =>
	nodes(e).flatMap((n) => {
		switch (n.type) {
			case "VectorSelector":
				return n.matchers.filter((m) => m.name !== "__name__").map((m) => m.name)
			case "Aggregate":
				return n.grouping
			case "Binary":
				return n.matching === undefined ? [] : [...n.matching.labels, ...n.matching.include]
			default:
				return []
		}
	})

Oracle.test({
	id: "print-label-name",
	statement:
		"For every label name parse can produce, print writes it bare exactly when it is a legacy label name ([a-zA-Z_][a-zA-Z0-9_]*, keywords included), and quoted otherwise.",
	authority:
		"Prometheus docs, Data model: label names match [a-zA-Z_][a-zA-Z0-9_]*, and a name outside that set is written quoted (UTF-8 names); parser.test.ts reads keywords as label names bare (`sum by (by, on, ...)`).",
	limits: "Label names are those parse leaves: the legacy form or empty.",
	owns: ["src/print.ts"],
	histories,
	resolve,
	model: (plan) => labelNamesOf(plan.expr).map((name) => ({ name, bare: LEGACY_LABEL.test(name) })),
	reached: (plan) => reached(plan),
	run: Oracle.trace((plan: Plan, observe) => {
		for (const name of labelNamesOf(plan.expr)) {
			const text = print({
				type: "Aggregate",
				op: "sum",
				expr: UP,
				param: undefined,
				grouping: [name],
				without: false,
			})
			observe("label", { name, bare: text.startsWith(`sum by (${name})`) })
		}
	}),
	check: (_plan, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.differs(
			"label / label spelling",
			trace.filter((o) => o.checkpoint === "label").map((o) => o.value),
			expected,
		),
	calibrations: [
		{
			name: "a legacy label name quoted",
			history: "group modifier",
			corrupt: (trace, plan) =>
				replace(trace, "label", { name: labelNamesOf(plan.expr)[0] ?? "", bare: false }),
		},
	],
})

/** The text outside every quoted string. */
const unquoted = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"/g, '""')
const count = (text: string, pattern: RegExp) => (unquoted(text).match(pattern) ?? []).length

/** How many of each clause a tree sets: a modifier, a grouping, a matching clause or `bool`. */
const clauses = (e: Expr) => {
	const all = nodes(e)
	const modified = all.flatMap((n) => (n.type === "VectorSelector" || n.type === "Subquery" ? [n] : []))
	const binaries = all.flatMap((n) => (n.type === "Binary" ? [n] : []))
	return {
		offset: modified.filter((n) => n.offsetMs !== 0).length,
		at: modified.filter((n) => n.at !== undefined).length,
		grouping: all.filter((n) => n.type === "Aggregate" && (n.without || n.grouping.length > 0)).length,
		matching: binaries.filter((n) => n.matching !== undefined).length,
		group: binaries.filter((n) => n.matching !== undefined && n.matching.card !== "one-to-one").length,
		bool: binaries.filter((n) => n.returnBool).length,
		emptyBraces: 0,
	}
}

Oracle.test({
	id: "print-clauses",
	statement:
		"For every tree parse can produce, print writes each clause the tree sets once and no clause it leaves unset: an offset only when it is not zero, @ only when set, by/without only for a non-empty grouping or without, on/ignoring only for a matching clause, group_left/group_right only for that cardinality, bool only when set, and no empty braces after a bare metric name.",
	authority:
		'parser.test.ts pins print\'s text: "a + b * c ^ d ^ e > bool 1 or f", "(a + b) * c", "x * -1", "-2 ^ 2", "(-2) ^ 2", none carrying an unset clause; print.ts: "An explicit empty ignoring() is part of the AST; keep it".',
	limits: "Counts clauses; whitespace between tokens is not judged.",
	owns: ["src/print.ts"],
	histories,
	resolve,
	model: (plan) => clauses(plan.expr),
	reached: (plan) => reached(plan),
	run: Oracle.trace((plan: Plan, observe) => {
		const text = print(plan.expr)
		observe("clauses", {
			offset: count(text, / offset -?\d/g),
			at: count(text, / @ /g),
			grouping: count(text, / (by|without) \(/g),
			matching: count(text, / (on|ignoring)\(/g),
			group: count(text, / group_(left|right)\(/g),
			bool: count(text, / bool /g),
			emptyBraces: count(text, /\{\}/g),
		})
	}),
	check: (_plan, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.differs("clauses / clauses", valueAt(trace, "clauses"), expected),
	calibrations: [
		{
			name: "a zero offset written out",
			history: "group modifier",
			corrupt: (trace, plan) =>
				replace(trace, "clauses", { ...clauses(plan.expr), offset: clauses(plan.expr).offset + 1 }),
		},
	],
})

// ---- @ seconds ----

Oracle.test({
	id: "at-seconds",
	statement:
		"For every finite number of seconds s whose milliseconds are a safe integer, parse(`up @ s`) sets the @ time to s * 1000 rounded to a whole millisecond, halves away from zero, and never -0.",
	authority:
		'parser.ts at(): "timestamp.FromFloatSeconds: whole milliseconds, halves away from zero"; literals.ts roundHalfAway JSDoc ("Go\'s math.Round"); parser.test.ts "converts numeric durations and @ times the way Prometheus does".',
	limits: "Seconds written as JavaScript prints them.",
	owns: ["src/literals.ts#roundHalfAway"],
	histories: {
		arbitrary: Gen.oneOf(
			Gen.pick([-0.0004, -0.0005, 0.0005, 0.0004, 1.0005, -2.5e-3]),
			Gen.int(-2_000_000_000, 2_000_000_000),
			Gen.between(-MAX_SAFE_SECONDS, MAX_SAFE_SECONDS),
		),
		runs: 200,
		seed: 1,
		states: ["rounds to zero from below", "a half"],
		constructed: [
			{
				name: "rounds to zero from below",
				enters: ["rounds to zero from below"],
				history: -0.0004,
			},
			{ name: "a half", enters: ["a half"], history: -0.0005 },
		],
	},
	resolve: (seconds: number) => seconds,
	model: (seconds) => ({ kind: "time", timeMs: atMs(seconds) }),
	reached: (seconds) => [
		...(seconds < 0 && atMs(seconds) === 0 ? ["rounds to zero from below"] : []),
		...(Math.abs(seconds * 1000 - Math.trunc(seconds * 1000)) === 0.5 ? ["a half"] : []),
	],
	run: Oracle.trace((seconds: number, observe) => {
		const result = parsed(`up @ ${String(seconds)}`)
		observe("at", "expr" in result && result.expr.type === "VectorSelector" ? result.expr.at : result)
	}),
	check: (_s, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.differs("at / rounding", valueAt(trace, "at"), expected),
	calibrations: [
		{
			name: "negative zero",
			history: "rounds to zero from below",
			corrupt: (trace) => replace(trace, "at", { kind: "time", timeMs: -0 }),
		},
	],
})

// ---- durations ----

const UNIT_NAMES = ["y", "w", "d", "h", "m", "s", "ms"] as const
type PlainForm = "decimal" | "hex" | "octal" | "exponent" | "separated" | "int64 edge" | "overflow"
interface DurationHistory {
	readonly ms: number
	readonly parts: ReadonlyArray<readonly [number, number]>
	readonly plain: { readonly int: number; readonly frac: string; readonly form: PlainForm }
	readonly junk: string
}
const durationHistory: Gen.Arbitrary<DurationHistory> = Gen.all({
	ms: Gen.oneOf(
		Gen.pick([0, 1, 1000, 60_000, MAX_DURATION_MS]),
		Gen.int(-MAX_DURATION_MS, MAX_DURATION_MS),
		// Whole years, weeks and days, which a uniform draw over the int64 range almost never hits.
		Gen.map(
			Gen.all([Gen.int(-200, 200), Gen.pick([31_536_000_000, 604_800_000, 86_400_000])]),
			([n, unit]) => Num.multiply(n, unit),
		),
	),
	parts: Gen.array(Gen.all([Gen.oneOf(Gen.int(0, 1000), Gen.int(0, 400_000_000)), Gen.int(0, 6)]), {
		minLength: 1,
		maxLength: 4,
	}),
	// Neither a unit duration nor a number: no duration at all.
	junk: Gen.pick(["", "1.5m", "-1m", "1m ", "m", "1mm", "1M", "1h-1m", "0x1m"]),
	plain: Gen.all({
		int: Gen.int(0, 2 ** 20),
		frac: Gen.pick(["", "0", "5", "25", "125", "001", "999"]),
		form: Gen.pick(["decimal", "hex", "octal", "exponent", "separated", "int64 edge", "overflow"]),
	}),
})

/** A plain-number duration's text and its milliseconds, the number of seconds read as Go reads it. */
const plainDuration = (
	p: DurationHistory["plain"],
): { readonly text: string; readonly ms: number | "undefined" } => {
	switch (p.form) {
		case "decimal":
			return {
				text: p.frac === "" ? String(p.int) : `${p.int}.${p.frac}`,
				ms: p.int * 1000 + Number(p.frac.padEnd(3, "0")),
			}
		case "hex":
			return { text: `0x${p.int.toString(16)}`, ms: p.int * 1000 }
		case "octal":
			// A leading 0 makes an octal integer, as Go's ParseInt with base 0 reads it.
			return { text: `0${p.int.toString(8)}`, ms: p.int * 1000 }
		case "exponent":
			return { text: `${p.int}e3`, ms: p.int * 1_000_000 }
		case "separated": {
			const digits = String(p.int)
			return { text: digits.length > 1 ? `${digits[0]}_${digits.slice(1)}` : digits, ms: p.int * 1000 }
		}
		// 2^63 ns exactly, one past Go's largest int64 duration.
		case "int64 edge":
			return { text: "9223372036.854775808", ms: "undefined" }
		case "overflow":
			return { text: `${p.int + 1}e300`, ms: "undefined" }
	}
}

const unitParts = (h: DurationHistory) => h.parts.map(([count, u]) => [count, UNIT_NAMES[u] ?? "ms"] as const)
const unitsInOrder = (h: DurationHistory) =>
	h.parts.every(([, u], i) => i === 0 || u > (h.parts[i - 1]?.[1] ?? UNIT_NAMES.length))

Oracle.test({
	id: "duration-spelling",
	statement:
		'For every duration of -MAX..MAX ms (Go\'s int64 nanoseconds), formatDuration spells it as Prometheus does (a whole number of years as y, else a whole number of weeks as w, else each unit from d down to ms that it holds, largest first, "0s" for zero, a leading "-" when negative), and parseDurationMs reads every non-negative spelling back to its milliseconds.',
	authority:
		'literals.ts formatDuration JSDoc: "Prometheus\' canonical spelling of a duration, the inverse of `parseDurationMs`"; parser.test.ts "formats negative durations so they parse back"; Prometheus model.Duration.String.',
	limits: "None within the int64 range.",
	owns: ["src/literals.ts#formatDuration"],
	histories: {
		arbitrary: durationHistory,
		runs: 200,
		seed: 1,
		states: ["zero", "negative", "longest", "whole years", "whole weeks", "days past weeks"],
		constructed: [
			{
				name: "a whole number of years",
				enters: ["whole years"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: 2 * 31_536_000_000 }),
			},
			{
				name: "a whole number of weeks",
				enters: ["whole weeks"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: 2 * 604_800_000 }),
			},
			{
				name: "90 days",
				enters: ["days past weeks"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: 90 * 86_400_000 }),
			},
			{
				name: "zero",
				enters: ["zero"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: 0 }),
			},
			{
				name: "negative",
				enters: ["negative"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: -90_000 }),
			},
			{
				name: "longest",
				enters: ["longest"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, ms: MAX_DURATION_MS }),
			},
		],
	},
	resolve: (h: DurationHistory) => h,
	model: (h) => ({ text: durationSpelling(h.ms), back: h.ms < 0 ? null : h.ms }),
	reached: (h) => [
		...(h.ms === 0 ? ["zero"] : []),
		...(h.ms < 0 ? ["negative"] : []),
		...(h.ms === MAX_DURATION_MS ? ["longest"] : []),
		...(h.ms > 0 && h.ms % 31_536_000_000 === 0 ? ["whole years"] : []),
		...(h.ms > 0 && h.ms % 31_536_000_000 !== 0 && h.ms % 604_800_000 === 0 ? ["whole weeks"] : []),
		...(h.ms > 604_800_000 && h.ms % 604_800_000 !== 0 ? ["days past weeks"] : []),
	],
	run: Oracle.trace((h: DurationHistory, observe) => {
		const text = formatDuration(h.ms)
		observe("format", text)
		observe("back", h.ms < 0 ? null : (parseDurationMs(text) ?? "undefined"))
	}),
	check: (_h, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.first(
			Oracle.differs("format / spelling", valueAt(trace, "format"), expected.text),
			Oracle.differs("back / inverse", valueAt(trace, "back"), expected.back),
		),
	calibrations: [
		{
			name: "units in the wrong order",
			label: "format / spelling",
			history: "negative",
			corrupt: (trace) => replace(trace, "format", "-30s1m"),
		},
		{
			name: "weeks when they do not divide the duration",
			label: "format / spelling",
			history: "90 days",
			corrupt: (trace) => replace(trace, "format", "12w6d"),
		},
		{
			name: "days when weeks divide the duration",
			label: "format / spelling",
			history: "a whole number of weeks",
			corrupt: (trace) => replace(trace, "format", "14d"),
		},
	],
})

Oracle.test({
	id: "duration-parse",
	statement:
		"For every unit duration text (counts with units y, w, d, h, m, s, ms), parseDurationMs returns the sum of its parts when the units come largest first, each once, and the sum fits Go's int64 nanoseconds, and undefined otherwise; for every plain number of seconds (decimal, hex, leading-zero octal, exponent, _ between digits), it returns the seconds in whole milliseconds.",
	authority:
		'Prometheus docs, Time durations: "Units must be ordered from the longest to the shortest. A given unit must only appear once"; literals.ts parseDurationMs and parsePlainNumber JSDoc ("as Go reads it: exponents, and `_` only between digits") and the octal comment; parser.test.ts "refuses durations past Go\'s int64 nanoseconds".',
	limits: "Plain numbers are integers below 2^20 seconds, fractions of at most three digits, and exponent e3.",
	owns: ["src/literals.ts#parseDurationMs"],
	histories: {
		arbitrary: durationHistory,
		runs: 200,
		seed: 1,
		states: ["out of order", "too long", "in order", "seconds out of range", "not a duration"],
		constructed: [
			{
				name: "out of order",
				enters: ["out of order"],
				build: (h: DurationHistory): DurationHistory => ({
					...h,
					parts: [
						[1, 4],
						[30, 3],
					],
				}),
			},
			{
				name: "too long",
				enters: ["too long", "in order"],
				build: (h: DurationHistory): DurationHistory => ({
					...h,
					parts: [
						[292, 0],
						[25, 1],
					],
				}),
			},
			{
				name: "in order",
				enters: ["in order"],
				build: (h: DurationHistory): DurationHistory => ({
					...h,
					parts: [
						[1, 3],
						[30, 4],
						[500, 6],
					],
				}),
			},
			{
				name: "seconds out of range",
				enters: ["seconds out of range"],
				build: (h: DurationHistory): DurationHistory => ({
					...h,
					plain: { ...h.plain, form: "int64 edge" },
				}),
			},
			{
				name: "not a duration",
				enters: ["not a duration"],
				build: (h: DurationHistory): DurationHistory => ({ ...h, junk: "1.5m" }),
			},
		],
	},
	resolve: (h: DurationHistory) => h,
	model: (h) => {
		const total = durationValue(unitParts(h))
		return {
			units: unitsInOrder(h) && total <= MAX_DURATION_MS ? total : "undefined",
			plain: plainDuration(h.plain).ms,
			junk: "undefined",
		}
	},
	reached: (h) => [
		...(h.plain.form === "int64 edge" ? ["seconds out of range"] : []),
		...(h.junk === "1.5m" ? ["not a duration"] : []),
		...(unitsInOrder(h) ? ["in order"] : ["out of order"]),
		...(unitsInOrder(h) && durationValue(unitParts(h)) > MAX_DURATION_MS ? ["too long"] : []),
	],
	run: Oracle.trace((h: DurationHistory, observe) => {
		const text = unitParts(h)
			.map(([count, unit]) => `${count}${unit}`)
			.join("")
		observe("units", parseDurationMs(text) ?? "undefined")
		observe("plain", parseDurationMs(plainDuration(h.plain).text) ?? "undefined")
		observe("junk", parseDurationMs(h.junk) ?? "undefined")
	}),
	check: (_h, trace: ReadonlyArray<Oracle.Observation>, expected) =>
		Oracle.first(
			Oracle.differs("units / unit durations", valueAt(trace, "units"), expected.units),
			Oracle.differs("plain / seconds", valueAt(trace, "plain"), expected.plain),
			Oracle.differs("junk / unit durations", valueAt(trace, "junk"), expected.junk),
		),
	calibrations: [
		{
			name: "out-of-order units accepted",
			label: "units / unit durations",
			history: "out of order",
			corrupt: (trace) => replace(trace, "units", 3_660_000),
		},
	],
})
