import * as Big from "effect/BigInt"
import * as Num from "effect/Number"
import type { AtModifier, BinaryOp, Expr, LabelMatcher, VectorSelector } from "./ast"
import { functionSignature } from "./functions"
import { formatDuration, roundHalfAway } from "./literals"

const IDENTIFIER = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/

/** Keywords and number words, which PromQL reads in any case. */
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

/** Names that would read as a keyword, number or function if printed bare: keep them quoted. */
const reserved = (name: string): boolean => {
	const lower = name.toLowerCase()
	return KEYWORDS.has(lower) || functionSignature(lower) !== undefined
}

const quote = (value: string): string => JSON.stringify(value)

const labelName = (name: string): string => (LABEL_NAME.test(name) ? name : quote(name))

const number = (value: number): string => {
	if (value === Number.POSITIVE_INFINITY) return "Inf"
	if (value === Number.NEGATIVE_INFINITY) return "-Inf"
	return Object.is(value, -0) ? "-0" : String(value)
}

/** The float `ulps` steps from `x` in its bit pattern: toward zero for a negative count. */
const neighbour = (x: number, ulps: bigint): number => {
	const bits = new BigInt64Array(new Float64Array([x]).buffer)
	bits[0] = Big.sum(bits[0] ?? 0n, ulps)
	return new Float64Array(bits.buffer)[0] ?? x
}

/** Seconds that `parse` rounds back to `timeMs`: past 2^51 ms the float nearest `timeMs / 1000` may not. */
const atSeconds = (timeMs: number): string => {
	const seconds = Num.divideUnsafe(timeMs, 1000)
	// The nearest float only ever overshoots away from zero, so the one below it in size is the fix.
	const exact = [seconds, neighbour(seconds, -1n)].find(
		(s) => roundHalfAway(Num.multiply(Number(number(s)), 1000)) === timeMs,
	)
	return number(exact ?? seconds)
}

const modifiers = (offsetMs: number, at: AtModifier | undefined): string => {
	let out = ""
	if (at !== undefined) {
		out = `${out}${at.kind === "start" ? " @ start()" : at.kind === "end" ? " @ end()" : ` @ ${atSeconds(at.timeMs)}`}`
	}
	if (offsetMs !== 0) out += ` offset ${formatDuration(offsetMs)}`
	return out
}

const matcher = (m: LabelMatcher): string => `${labelName(m.name)}${m.op}${quote(m.value)}`

const selector = (s: VectorSelector, range: string): string => {
	// A metric name reads back as the first matcher, so only a lone name matcher already first is
	// written as the name; any other `__name__` matcher is spelled out where it stands.
	const [first, ...others] = s.matchers
	const shorthand =
		first !== undefined &&
		first.name === "__name__" &&
		first.op === "=" &&
		others.every((m) => m.name !== "__name__")
	const bare = shorthand && IDENTIFIER.test(first.value) && !reserved(first.value)
	const rest = bare ? others : s.matchers
	const parts = rest.map((m, i) => (shorthand && !bare && i === 0 ? quote(m.value) : matcher(m)))
	const head = bare ? first.value : ""
	const block = parts.length > 0 || head === "" ? `{${parts.join(", ")}}` : ""
	return `${head}${block}${range}${modifiers(s.offsetMs, s.at)}`
}

const grouping = (labels: ReadonlyArray<string>): string => `(${labels.map(labelName).join(", ")})`

/** Prometheus' binary precedence, loosest first; `^` alone is right-associative. */
const PRECEDENCE = {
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

/** The number a chain of signs over a number literal reads as, if `expr` is one. */
const foldedLiteral = (expr: Expr): number | undefined => {
	if (expr.type === "NumberLiteral") return expr.value
	if (expr.type !== "Unary") return undefined
	const inner = foldedLiteral(expr.expr)
	return inner === undefined ? undefined : expr.op === "-" ? -inner : inner
}

/** A binary operand, parenthesized only where precedence or associativity would regroup it. */
const operand = (child: Expr, parentOp: BinaryOp, side: "lhs" | "rhs"): string => {
	const parent = PRECEDENCE[parentOp]
	if (child.type === "Binary") {
		const own = PRECEDENCE[child.op]
		const rightAssoc = parentOp === "^"
		const regroups = own < parent || (own === parent && (rightAssoc ? side === "lhs" : side === "rhs"))
		return regroups ? `(${print(child)})` : print(child)
	}
	// Signs on a number fold into it, so `--1 ^ b` and `+2 ^ b` have the bases 1 and 2.
	const literal = foldedLiteral(child)
	if (literal !== undefined && child.type === "Unary" && parentOp === "^" && side === "lhs")
		return operand({ type: "NumberLiteral", value: literal }, parentOp, side)
	// `-a ^ b` and `-2 ^ b` are `-(a ^ b)`, so a negated base needs its parentheses.
	const negated =
		child.type === "Unary" ||
		(child.type === "NumberLiteral" && (child.value < 0 || Object.is(child.value, -0)))
	if (negated && parentOp === "^" && side === "lhs") return `(${print(child)})`
	return print(child)
}

/** A subquery body or negated operand that is itself an operator keeps its parentheses. */
const wrapped = (expr: Expr): string =>
	expr.type === "Binary" || expr.type === "Unary" ? `(${print(expr)})` : print(expr)

/** Print an expression as PromQL. Parsing the output yields the same AST. */
export const print = (expr: Expr): string => {
	switch (expr.type) {
		case "NumberLiteral":
			return number(expr.value)
		case "StringLiteral":
			return quote(expr.value)
		case "VectorSelector":
			return selector(expr, "")
		case "MatrixSelector":
			return selector(expr.vector, `[${formatDuration(expr.rangeMs)}]`)
		case "Subquery":
			return `${wrapped(expr.expr)}[${formatDuration(expr.rangeMs)}:${
				expr.stepMs === undefined ? "" : formatDuration(expr.stepMs)
			}]${modifiers(expr.offsetMs, expr.at)}`
		case "Call":
			return `${expr.func}(${expr.args.map(print).join(", ")})`
		case "Paren":
			return `(${print(expr.expr)})`
		case "Unary": {
			// A unary operator binds like `*`, so only a `^` operand prints bare.
			const bare = expr.expr.type !== "Binary" || expr.expr.op === "^"
			return `${expr.op}${bare ? print(expr.expr) : `(${print(expr.expr)})`}`
		}
		case "Aggregate": {
			const args =
				expr.param === undefined ? print(expr.expr) : `${print(expr.param)}, ${print(expr.expr)}`
			const mod =
				expr.without || expr.grouping.length > 0
					? ` ${expr.without ? "without" : "by"} ${grouping(expr.grouping)}`
					: ""
			return `${expr.op}${mod} (${args})`
		}
		case "Binary": {
			let mod = expr.returnBool ? " bool" : ""
			const m = expr.matching
			// An explicit empty ignoring() is part of the AST; keep it so the output re-parses the same.
			if (m !== undefined) mod += ` ${m.on ? "on" : "ignoring"}${grouping(m.labels)}`
			if (m?.card === "many-to-one") mod += ` group_left${grouping(m.include)}`
			if (m?.card === "one-to-many") mod += ` group_right${grouping(m.include)}`
			return `${operand(expr.lhs, expr.op, "lhs")} ${expr.op}${mod} ${operand(expr.rhs, expr.op, "rhs")}`
		}
	}
}
