import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
// Pure formula evaluation over query-builder timeseries results. Lives in
// @maple/query-engine (no React/DOM deps) so both the web renderer and the
// server-side widget inspector evaluate `formulas[]` identically — keeping the
// "authoritative" inspect verdict in lockstep with what the chart renders.
//
// It is a safe shunting-yard → RPN evaluator over +, -, *, / and parentheses
// with query aliases as variables — NO `eval`/`new Function`.

export interface FormulaDraft {
	id: string
	name: string
	expression: string
	legend: string
}

export interface TimeseriesPoint {
	bucket: string
	series: Record<string, number>
}

export interface QueryRunResult {
	queryId: string
	queryName: string
	source: string
	/** Grouped results can have a real group literally named "all". */
	grouped?: boolean
	/** An empty bucket holds no reading (a latency, a ratio, a gauge), so it stays absent instead of 0. */
	readonly isReading?: boolean
	/** Uppercase references used by a successfully evaluated formula. */
	readonly operandNames?: ReadonlyArray<string>
	status: "success" | "error"
	error: string | null
	warnings: string[]
	data: TimeseriesPoint[]
}

type FormulaOperator = "+" | "-" | "*" | "/"
type FormulaUnaryOperator = "u-"

type FormulaToken =
	| { type: "number"; value: number }
	| { type: "identifier"; value: string }
	| { type: "operator"; value: FormulaOperator }
	| { type: "unary"; value: FormulaUnaryOperator }
	| { type: "leftParen" }
	| { type: "rightParen" }

const WARNING_BUCKET_SAMPLE_SIZE = 3

function tokenizeFormula(expression: string): {
	tokens: FormulaToken[]
	error: string | null
} {
	const tokens: FormulaToken[] = []
	const tokenRegex = /\s*([A-Za-z][A-Za-z0-9_]*|\d+(?:\.\d+)?|\.\d+|[()+\-*/])/y
	let index = 0

	while (index < expression.length) {
		tokenRegex.lastIndex = index
		const rawToken = tokenRegex.exec(expression)?.[1]

		if (rawToken === undefined) {
			const remaining = Str.trim(Str.slice(index)(expression))
			if (!remaining) {
				break
			}

			return {
				tokens: [],
				error: `Invalid token near: ${Str.slice(0, 16)(remaining)}`,
			}
		}

		index = tokenRegex.lastIndex

		if (rawToken === "(") {
			tokens.push({ type: "leftParen" })
			continue
		}

		if (rawToken === ")") {
			tokens.push({ type: "rightParen" })
			continue
		}

		if (rawToken === "+" || rawToken === "-" || rawToken === "*" || rawToken === "/") {
			tokens.push({ type: "operator", value: rawToken })
			continue
		}

		if (/^\d/.test(rawToken) || Str.startsWith(".")(rawToken)) {
			tokens.push({ type: "number", value: Number.parseFloat(rawToken) })
			continue
		}

		tokens.push({ type: "identifier", value: Str.toUpperCase(rawToken) })
	}

	return { tokens, error: null }
}

function compileFormula(expression: string): {
	rpn: FormulaToken[]
	identifiers: string[]
	error: string | null
} {
	const trimmed = Str.trim(expression)
	if (!trimmed) {
		return {
			rpn: [],
			identifiers: [],
			error: "Formula expression is empty",
		}
	}

	const tokenized = tokenizeFormula(trimmed)
	if (tokenized.error) {
		return { rpn: [], identifiers: [], error: tokenized.error }
	}

	const output: FormulaToken[] = []
	const operatorStack: FormulaToken[] = []
	/** Move the top operator to the output; a no-op on an empty stack. */
	const emitTop = (): void => {
		const top = operatorStack.pop()
		if (top !== undefined) output.push(top)
	}
	const identifiers = new Set<string>()
	const precedence: Record<FormulaOperator, number> = {
		"+": 1,
		"-": 1,
		"*": 2,
		"/": 2,
	} satisfies Record<FormulaOperator, number>

	let needsOperand = true
	const invalid = { rpn: [], identifiers: [], error: "Invalid formula expression" }

	for (const token of tokenized.tokens) {
		// Check infix order before rewriting to RPN. A misplaced operator such
		// as "A B +" can otherwise produce a perfectly valid stack program.
		if (token.type === "number" || token.type === "identifier") {
			if (!needsOperand) return invalid
			if (token.type === "identifier") identifiers.add(token.value)
			output.push(token)
			needsOperand = false
			continue
		}

		if (token.type === "leftParen") {
			if (!needsOperand) return invalid
			operatorStack.push(token)
			continue
		}

		if (token.type === "rightParen") {
			if (needsOperand) return invalid
			let foundLeftParen = false

			for (let top = operatorStack.pop(); top !== undefined; top = operatorStack.pop()) {
				if (top.type === "leftParen") {
					foundLeftParen = true
					break
				}
				output.push(top)
			}
			// After the operand inside the parens has been emitted, any unary
			// operator that was waiting on it should be applied next.
			while (operatorStack.at(-1)?.type === "unary") emitTop()

			if (!foundLeftParen) {
				return {
					rpn: [],
					identifiers: [],
					error: "Mismatched parentheses in formula",
				}
			}

			continue
		}

		if (token.type === "operator") {
			if (needsOperand) {
				if (token.value !== "-") return invalid
				// Unary minus: high-precedence single-operand operator. Push it
				// directly onto the operator stack without popping any pending
				// binary operator — its operand hasn't been read yet.
				operatorStack.push({ type: "unary", value: "u-" })
				continue
			}

			while (operatorStack.length > 0) {
				const top = operatorStack[Num.decrement(operatorStack.length)]
				if (top === undefined) break
				if (top.type === "unary") {
					emitTop()
					continue
				}
				if (top.type !== "operator") {
					break
				}

				if (precedence[top.value] < precedence[token.value]) {
					break
				}

				emitTop()
			}

			operatorStack.push(token)
			needsOperand = true
		}
	}

	if (needsOperand) return invalid
	for (let top = operatorStack.pop(); top !== undefined; top = operatorStack.pop()) {
		if (top.type === "leftParen" || top.type === "rightParen") {
			return {
				rpn: [],
				identifiers: [],
				error: "Mismatched parentheses in formula",
			}
		}
		output.push(top)
	}

	return {
		rpn: output,
		identifiers: [...identifiers],
		error: null,
	}
}

function evaluateCompiledFormula(
	rpn: FormulaToken[],
	variableValues: Record<string, number>,
): {
	value: number | null
	error: string | null
	reason: "division_by_zero" | "other" | null
} {
	const stack: number[] = []

	for (const token of rpn) {
		if (token.type === "number") {
			stack.push(token.value)
			continue
		}

		if (token.type === "identifier") {
			const value = variableValues[token.value]
			if (value == null) {
				return {
					value: null,
					error: `Unknown reference: ${token.value}`,
					reason: "other",
				}
			}

			stack.push(value)
			continue
		}

		if (token.type === "unary") {
			if (stack.length < 1) {
				return { value: null, error: "Invalid formula expression", reason: "other" }
			}
			const operand = stack.pop() ?? 0
			if (token.value === "u-") {
				stack.push(-operand)
				continue
			}
			return { value: null, error: "Invalid formula token", reason: "other" }
		}

		if (token.type !== "operator") {
			return { value: null, error: "Invalid formula token", reason: "other" }
		}

		if (stack.length < 2) {
			return { value: null, error: "Invalid formula expression", reason: "other" }
		}

		// Guarded by the `stack.length < 2` check above; `?? 0` is the arithmetic
		// identity that keeps the expression total either way.
		const right = stack.pop() ?? 0
		const left = stack.pop() ?? 0

		if (token.value === "+") {
			stack.push(Num.sum(left, right))
			continue
		}

		if (token.value === "-") {
			stack.push(Num.subtract(left, right))
			continue
		}

		if (token.value === "*") {
			stack.push(Num.multiply(left, right))
			continue
		}

		if (right === 0) {
			return {
				value: null,
				error: "Division by zero in formula",
				reason: "division_by_zero",
			}
		}

		stack.push(Num.divideUnsafe(left, right))
	}

	const [value] = stack
	if (stack.length !== 1 || value === undefined) {
		return { value: null, error: "Invalid formula expression", reason: "other" }
	}

	if (!Number.isFinite(value)) {
		return { value: null, error: "Formula result is not finite", reason: "other" }
	}

	return { value, error: null, reason: null }
}

function aggregateByBucket(points: TimeseriesPoint[]): Map<string, number> {
	const aggregated = new Map<string, number>()

	for (const point of points) {
		if (Rec.keys(point.series).length === 0) {
			continue
		}

		const total = Arr.reduce(Rec.values(point.series), 0, (sum, value) =>
			Num.sum(sum, Number.isFinite(value) ? value : 0),
		)
		aggregated.set(point.bucket, total)
	}

	return aggregated
}

function listIntersectedBuckets(
	bucketMaps: Array<ReadonlyMap<string, number> | ReadonlySet<string>>,
): string[] {
	const [first, ...rest] = bucketMaps
	if (first === undefined) {
		return []
	}

	return Arr.filter([...first.keys()], (bucket) =>
		Arr.every(rest, (bucketMap) => bucketMap.has(bucket)),
	).sort()
}

function listUnionBuckets(bucketMaps: Iterable<ReadonlyMap<string, number> | ReadonlySet<string>>): string[] {
	const bucketSet = new Set<string>()

	for (const bucketMap of bucketMaps) {
		for (const bucket of bucketMap.keys()) {
			bucketSet.add(bucket)
		}
	}

	return Array.from(bucketSet).sort()
}

function formatBucketWarning(reason: string, buckets: string[]): string {
	if (buckets.length === 0) {
		return ""
	}

	const sample = buckets.slice(0, WARNING_BUCKET_SAMPLE_SIZE)
	const suffix =
		buckets.length > WARNING_BUCKET_SAMPLE_SIZE
			? ` (examples: ${Arr.join(sample, ", ")}, +${Num.subtract(buckets.length, sample.length)} more)`
			: ` (bucket${sample.length === 1 ? "" : "s"}: ${Arr.join(sample, ", ")})`

	return `Skipped ${buckets.length} ${buckets.length === 1 ? "bucket" : "buckets"} due to ${reason}${suffix}`
}

export function buildFormulaResults(
	formulas: FormulaDraft[],
	queryResults: QueryRunResult[],
	options?: { readonly includeEmptyBuckets?: boolean },
): QueryRunResult[] {
	if (formulas.length === 0) {
		return []
	}

	const formulaResults: QueryRunResult[] = []
	const seriesByAlias = new Map<string, Map<string, number>>()
	const grids = options?.includeEmptyBuckets ? new Map<string, Set<string>>() : undefined

	for (const result of queryResults) {
		if (result.status !== "success") {
			continue
		}

		const alias = Str.toUpperCase(result.queryName)
		seriesByAlias.set(alias, aggregateByBucket(result.data))
		grids?.set(alias, new Set(Arr.map(result.data, (point) => point.bucket)))
	}

	const allBuckets = listUnionBuckets(seriesByAlias.values())
	// A constant shares every query boundary, even where no query reported a value.
	// Snapshot the source grids before a formula can replace an alias.
	const sourceGrids = grids === undefined ? [] : [...grids.values()]
	let constantGrid: string[] | undefined

	for (const formula of formulas) {
		const alias = Str.toUpperCase(formula.name)
		const compiled = compileFormula(formula.expression)

		if (compiled.error) {
			formulaResults.push({
				queryId: formula.id,
				queryName: formula.name,
				source: "formula",
				status: "error",
				error: compiled.error,
				warnings: [],
				data: [],
			})
			continue
		}

		const missingIdentifiers = Arr.filter(
			compiled.identifiers,
			(identifier) => !seriesByAlias.has(identifier),
		)
		if (missingIdentifiers.length > 0) {
			formulaResults.push({
				queryId: formula.id,
				queryName: formula.name,
				source: "formula",
				status: "error",
				error: `Unknown references: ${Arr.join(missingIdentifiers, ", ")}`,
				warnings: [],
				data: [],
			})
			continue
		}

		if (allBuckets.length === 0) {
			formulaResults.push({
				queryId: formula.id,
				queryName: formula.name,
				source: "formula",
				status: "error",
				error: "No successful query data available for formula execution",
				warnings: [],
				data: [],
			})
			continue
		}

		const referencedBucketMaps = Arr.filter(
			Arr.map(compiled.identifiers, (identifier) => seriesByAlias.get(identifier)),
			(bucketMap): bucketMap is Map<string, number> => bucketMap != null,
		)

		// Every operand must have a value in a bucket for the formula to evaluate there — a
		// missing operand is unknown, not zero, so nothing is synthesized.
		//
		// Consequence worth knowing before writing a formula: a term that is sparse or absent
		// (a filter matching a rare attribute value) empties the intersection and silences the
		// whole formula. Multi-term numerators over rare values are therefore not expressible
		// here; see the note in `dashboard-templates/infrastructure/cloudflare.ts`.
		const eligibleBuckets =
			referencedBucketMaps.length === 0 ? allBuckets : listIntersectedBuckets(referencedBucketMaps)

		// In chart mode the empty points distinguish missing readings from
		// timestamps that only a finer-grained operand was scheduled to report.
		const operands =
			grids === undefined
				? []
				: Arr.filter(
						Arr.map(compiled.identifiers, (id) => grids.get(id)),
						(grid): grid is Set<string> => grid !== undefined,
					)
		const sharedGrid = operands.length === 0 ? undefined : listIntersectedBuckets(operands)
		const eligibleBucketSet = new Set(eligibleBuckets)
		const missingOperandBuckets = Arr.filter(
			sharedGrid ?? listUnionBuckets(referencedBucketMaps),
			(bucket) => !eligibleBucketSet.has(bucket),
		)

		const warnings: string[] = []
		if (missingOperandBuckets.length > 0) {
			const warning = formatBucketWarning("missing values for formula operands", missingOperandBuckets)
			if (warning) {
				warnings.push(warning)
			}
		}

		const seriesName = Str.trim(formula.legend) || formula.name
		const data: TimeseriesPoint[] = []
		const divisionByZeroBuckets: string[] = []
		let evaluationError: string | null = null

		for (const bucket of eligibleBuckets) {
			const variableValues: Record<string, number> = {}

			for (const identifier of compiled.identifiers) {
				const bucketMap = seriesByAlias.get(identifier)
				if (bucketMap == null) {
					evaluationError = `Unknown reference: ${identifier} at bucket ${bucket}`
					break
				}

				const value = bucketMap.get(bucket)
				if (value == null) {
					evaluationError = `Unknown reference: ${identifier} at bucket ${bucket}`
					break
				}

				variableValues[identifier] = value
			}

			if (evaluationError) {
				break
			}

			const evaluated = evaluateCompiledFormula(compiled.rpn, variableValues)
			if (evaluated.error) {
				if (evaluated.reason === "division_by_zero") {
					divisionByZeroBuckets.push(bucket)
					continue
				}

				evaluationError = `${evaluated.error} at bucket ${bucket}`
				break
			}

			data.push({
				bucket,
				series: {
					[seriesName]: evaluated.value ?? 0,
				},
			})
		}

		if (divisionByZeroBuckets.length > 0) {
			const warning = formatBucketWarning("division by zero in formula", divisionByZeroBuckets)
			if (warning) {
				warnings.push(warning)
			}
		}

		if (evaluationError) {
			formulaResults.push({
				queryId: formula.id,
				queryName: formula.name,
				source: "formula",
				status: "error",
				error: evaluationError,
				warnings,
				data: [],
			})
			continue
		}

		if (data.length === 0) {
			// Name the operands, not just the outcome. "Formula produced no valid buckets" on a
			// five-operand ratio gives the reader nothing to act on; which alias came back empty
			// usually is the answer (a filter that matches nothing, a metric that isn't emitted).
			const emptyOperands = Arr.filter(
				compiled.identifiers,
				(identifier) => (seriesByAlias.get(identifier)?.size ?? 0) === 0,
			)
			const error =
				divisionByZeroBuckets.length > 0
					? "Formula produced no valid buckets due to division by zero"
					: emptyOperands.length > 0
						? `Formula produced no valid buckets — no data for ${Arr.join(emptyOperands, ", ")}`
						: "Formula produced no valid buckets"

			formulaResults.push({
				queryId: formula.id,
				queryName: formula.name,
				source: "formula",
				status: "error",
				error,
				warnings,
				data: [],
			})
			continue
		}

		// Charts need a row for a skipped bucket even when all operands are
		// hidden. Only insert it on the grid shared by every operand. Keep
		// empty points out of the evaluator and inspector's numeric inputs.
		let points = data
		if (grids !== undefined) {
			const buckets = sharedGrid ?? (constantGrid ??= listUnionBuckets(sourceGrids))
			grids.set(alias, new Set(buckets))
			if (buckets.length > data.length) {
				const byBucket = new Map(Arr.map(data, (point) => [point.bucket, point] as const))
				points = Arr.map(buckets, (bucket) => byBucket.get(bucket) ?? { bucket, series: {} })
			}
		}

		formulaResults.push({
			queryId: formula.id,
			queryName: formula.name,
			source: "formula",
			operandNames: compiled.identifiers,
			status: "success",
			error: null,
			warnings,
			data: points,
		})

		seriesByAlias.set(alias, aggregateByBucket(data))
	}

	return formulaResults
}
