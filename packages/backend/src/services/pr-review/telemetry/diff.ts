import { Number as Num, Array as Arr, Option, String as Str } from "effect"
/**
 * The parts of a unified diff the telemetry analysis reads: each line, which side it is on, and
 * the new-side line a finding about it can anchor to.
 */

export interface DiffLine {
	readonly kind: "add" | "del" | "ctx"
	readonly text: string
	/**
	 * On the new side for an added or context line. For a removed line, the new-side line the
	 * removal sits at, since GitHub anchors comments only on the new side.
	 */
	readonly newLine: number
	/** Which `@@` hunk of the patch the line is in, counted from 0. */
	readonly hunk: number
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/

export const parsePatch = (patch: string | null): ReadonlyArray<DiffLine> => {
	if (patch === null) return []
	const lines: Array<DiffLine> = []
	let newLine = 0
	let hunkIndex = -1
	for (const raw of Str.split("\n")(patch)) {
		const hunk = HUNK.exec(raw)
		if (hunk !== null) {
			newLine = Number(hunk[1])
			hunkIndex = Num.increment(hunkIndex)
			continue
		}
		// A deleted file's hunk starts at `+0,0`: test for the first hunk, not for line 0.
		if (hunkIndex < 0 || Str.startsWith("\\")(raw)) continue
		if (Str.startsWith("+")(raw)) {
			lines.push({ kind: "add", text: Str.slice(1)(raw), newLine, hunk: hunkIndex })
			newLine = Num.increment(newLine)
		} else if (Str.startsWith("-")(raw)) {
			lines.push({
				kind: "del",
				text: Str.slice(1)(raw),
				newLine: Num.ReducerMax.combine(1, newLine),
				hunk: hunkIndex,
			})
		} else {
			lines.push({ kind: "ctx", text: Str.slice(1)(raw), newLine, hunk: hunkIndex })
			newLine = Num.increment(newLine)
		}
	}
	return lines
}

/** Files whose strings say nothing about what production emits. */
const NOT_RUNTIME =
	/(^|\/)(__tests__|__mocks__|__fixtures__|test|tests|fixtures|e2e|docs?|examples?)\/|\.(test|spec|stories|e2e)\.[a-z]+$|\.(md|mdx|txt|snap|lock|json|ya?ml)$/i

export const isRuntimeSource = (path: string): boolean => !NOT_RUNTIME.test(path)

/** Mock, seed and lab data: it runs, so privacy still scans it, but it emits no production telemetry. */
const MOCK_DATA = /(^|\/)(testdata|fixtures?|mocks?|seeds?|labs?)\/|\.(mocks?|fixtures?|seed)\.[a-z]+$/i

export const isMockData = (path: string): boolean => MOCK_DATA.test(path)

/** A string literal in a line of code, and where it starts. */
export interface Literal {
	readonly value: string
	readonly index: number
	/** A template literal with an interpolation: its text is not a stable name. */
	readonly templated: boolean
}

export const STRING_LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n])*)\1/g

export const literalsOf = (text: string): ReadonlyArray<Literal> => {
	const out: Array<Literal> = []
	for (const match of Str.matchAll(STRING_LITERAL)(text)) {
		const value = match[2] ?? ""
		if (value.length < 3 || value.length > 160) continue
		out.push({ value, index: match.index ?? 0, templated: match[1] === "`" && Str.includes("${")(value) })
	}
	return out
}

/** Calls whose first argument names a span. */
export const SPAN_CALL =
	/(?:withSpan|startSpan|startActiveSpan|Effect\.fn|useSpan|makeSpan|tracer\.span|trace\.span|instrument|start_as_current_span|start_span)\s*\(\s*$/
/** Calls whose first argument names a metric instrument. */
const METRIC_CALL =
	/(?:Metric\.(?:counter|gauge|histogram|frequency|summary|timer)|create(?:Counter|Histogram|UpDownCounter|Gauge|ObservableGauge|ObservableCounter)|create_(?:counter|histogram|up_down_counter|gauge))\s*\(\s*$/
/** Calls that put attributes on a span, by name or as an object. */
const ATTRIBUTE_CALL =
	/(?:setAttributes?|annotateCurrentSpan|annotateSpans|addEvent|set_attributes?|SpanAttributes|attributes\s*:)/
const LOG_CALL =
	/\b(?:console\.(?:log|info|warn|error|debug)|logger\.(?:info|warn|warning|error|debug|trace)|log\.(?:info|warn|error|debug)|Effect\.log(?:Info|Warning|Error|Debug)?|logging\.(?:info|warning|error|debug)|slog\.(?:Info|Warn|Error|Debug))\s*\(/

/** A name the code passes to the telemetry API, classified by the call it is in. */
export interface EmittedName {
	readonly kind: "span" | "attribute" | "metric"
	readonly value: string
	readonly templated: boolean
}

const ATTRIBUTE_KEY = /^[a-z_][a-z0-9_]*(?:\.[a-z0-9_]+)+$/i
/** A literal that is the `key` of an OTLP `{ key, value: { stringValue } }` pair: payload data, not an API call. */
const OTLP_KEY_VALUE = /["']?\bkey["']?\s*:\s*$/

/**
 * Names a line hands to the telemetry API. `nearby` is the few lines above it, so an attribute
 * object spread over several lines is still recognized.
 */
export const emittedNames = (text: string, nearby: string): ReadonlyArray<EmittedName> => {
	const out: Array<EmittedName> = []
	for (const literal of literalsOf(text)) {
		const before = Str.slice(0, literal.index)(text)
		const after = Str.slice(Num.sum(Num.sum(literal.index, literal.value.length), 2))(text)
		if (SPAN_CALL.test(before)) {
			out.push({ kind: "span", value: literal.value, templated: literal.templated })
		} else if (METRIC_CALL.test(before)) {
			out.push({ kind: "metric", value: literal.value, templated: literal.templated })
		} else if (
			!literal.templated &&
			ATTRIBUTE_KEY.test(literal.value) &&
			!OTLP_KEY_VALUE.test(before) &&
			!(Str.trim(before) === "" && OTLP_KEY_VALUE.test(nearby)) &&
			(ATTRIBUTE_CALL.test(before) || (/^\s*[:,]/.test(after) && ATTRIBUTE_CALL.test(nearby)))
		) {
			out.push({ kind: "attribute", value: literal.value, templated: false })
		}
	}
	return out
}

export const isLogCall = (text: string): boolean => LOG_CALL.test(text)

/** A line that is only a comment, in the comment syntaxes runtime sources use. */
export const isCommentLine = (text: string): boolean => /^\s*(\/\/|#(?!\[)|\*|\/\*|--)/.test(text)

/**
 * Whether line `index` hands `name` to the telemetry API as a `kind`: a span, attribute or metric
 * call, read with the lines above it for an attribute object. A string that only holds the name
 * (`const note = "payment.provider"`) emits nothing.
 */
const emitsAt = (
	lines: ReadonlyArray<string>,
	index: number,
	name: string,
	kind: EmittedName["kind"],
): boolean => {
	const text = lines[index]
	if (text === undefined || isCommentLine(text)) return false
	const nearby = Arr.join(lines.slice(Num.ReducerMax.combine(0, Num.subtract(index, 4)), index), "\n")
	return Arr.some(
		emittedNames(text, nearby),
		(emitted) => emitted.kind === kind && emitted.value === name && !emitted.templated,
	)
}

/** The first line of a file that still emits a name as a `kind`, 1-based; undefined when none does. */
export const lineEmitting = (
	content: string,
	name: string,
	kind: EmittedName["kind"],
): number | undefined => {
	const lines = Str.split("\n")(content)
	return Option.getOrUndefined(
		Option.map(
			Arr.findFirstIndex(lines, (_, i) => emitsAt(lines, i, name, kind)),
			(index) => Num.increment(index),
		),
	)
}

/** Whether 1-based `line` of a file emits a name as a `kind`. */
export const lineEmitsAt = (
	content: string,
	line: number,
	name: string,
	kind: EmittedName["kind"],
): boolean => emitsAt(Str.split("\n")(content), Num.decrement(line), name, kind)
