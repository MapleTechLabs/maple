import { Number as Num, Match, Option, Record as Rec, Schema, Array as Arr, String as Str } from "effect"

export const Operator = Schema.Literals([
	"=",
	"!=",
	">",
	"<",
	">=",
	"<=",
	"contains",
	"!contains",
	"has",
	"!has",
	"exists",
	"!exists",
])
export type Operator = typeof Operator.Type

export const ParsedClause = Schema.Struct({
	key: Schema.String,
	/** The key as typed, for sources whose keys are case-sensitive (`track()` props). */
	rawKey: Schema.optionalKey(Schema.String),
	operator: Operator,
	value: Schema.String,
})
export type ParsedClause = typeof ParsedClause.Type

export class WhereClauseParseWarning extends Schema.TaggedError<WhereClauseParseWarning>()(
	"@maple/where-clause/errors/WhereClauseParseWarning",
	{
		message: Schema.String,
		clause: Schema.String,
	},
) {}

export const normalizeKey = (raw: string): string =>
	Match.value(Str.toLowerCase(Str.trim(raw))).pipe(
		Match.when("service", () => "service.name"),
		Match.when("span", () => "span.name"),
		// The stable semconv key is a resource attribute too; without this it fell
		// through to a span-attribute filter that matches nothing.
		Match.whenOr("environment", "env", "deployment.environment.name", () => "deployment.environment"),
		// `deployment.commit_sha` is retired telemetry, kept only as an alias so a
		// saved where-clause written against it still names the commit filter.
		Match.whenOr("commit_sha", "deployment.commit_sha", () => "vcs.ref.head.revision"),
		Match.when("root.only", () => "root_only"),
		Match.when("errors_only", () => "has_error"),
		Match.orElse((k) => k),
	)

export interface SpanField {
	readonly column: "SpanKind" | "StatusCode" | "StatusMessage"
	/** The stored spellings; a value is matched to one of them whatever its casing. */
	readonly values: ReadonlyArray<string>
	/** The OTLP enum prefix a value may carry (`SPAN_KIND_CLIENT`), lower case. */
	readonly enumPrefix: string
}

/**
 * Traces filter keys that name a field of the span, not an attribute: kind and status live in
 * their own columns, so reading them from the attribute map matched nothing.
 */
export const SPAN_FIELD_FILTERS = {
	"span.kind": {
		column: "SpanKind",
		values: ["Internal", "Server", "Client", "Producer", "Consumer", "Unspecified"],
		enumPrefix: "span_kind_",
	},
	"status.code": { column: "StatusCode", values: ["Ok", "Error", "Unset"], enumPrefix: "status_code_" },
	"status.message": { column: "StatusMessage", values: [], enumPrefix: "" },
} satisfies Record<string, SpanField>

export type SpanFieldKey = keyof typeof SPAN_FIELD_FILTERS

export const spanFieldOf = (key: string): Option.Option<SpanField> =>
	Rec.get<string, SpanField>(SPAN_FIELD_FILTERS, key)

const ATTRIBUTE_PREFIX = "attr."

/** A span field's name under any number of `attr.` prefixes: the keys the escape below owns. */
const namesSpanField = (key: string): boolean =>
	Str.startsWith(ATTRIBUTE_PREFIX)(key)
		? namesSpanField(Str.slice(ATTRIBUTE_PREFIX.length)(key))
		: Option.isSome(spanFieldOf(key))

/**
 * The filter key of a span attribute written `attr.<key>`. One named like a span field gains a
 * prefix (`attr.span.kind`), so the bare key always means the field and the attribute stays
 * reachable. An attribute already stored under such a name gains one too, so the two never meet.
 */
export const spanAttributeFilterKey = (attributeKey: string): string =>
	namesSpanField(attributeKey) ? `${ATTRIBUTE_PREFIX}${attributeKey}` : attributeKey

/** The span attribute a filter key names: `attr.span.kind` is the attribute `span.kind`. */
export const attributeOfFilterKey = (key: string): string => {
	const unprefixed = Str.startsWith(ATTRIBUTE_PREFIX)(key) ? Str.slice(ATTRIBUTE_PREFIX.length)(key) : key
	return unprefixed !== key && namesSpanField(unprefixed) ? unprefixed : key
}

/** A kind or status as it is stored (`Client`, `Error`), from any casing or the OTLP enum name. */
export const storedSpanFieldValue = (field: SpanField, value: string): string => {
	const lower = Str.toLowerCase(Str.trim(value))
	const bare =
		field.enumPrefix !== "" && Str.startsWith(field.enumPrefix)(lower)
			? Str.slice(field.enumPrefix.length)(lower)
			: lower
	return Option.getOrElse(
		Arr.findFirst(field.values, (stored) => Str.toLowerCase(stored) === bare),
		() => value,
	)
}

const TRUE_VALUES = new Set(["1", "true", "yes", "y"])
const FALSE_VALUES = new Set(["0", "false", "no", "n"])

export function parseBoolean(value: string): boolean | null {
	const normalized = Str.toLowerCase(Str.trim(value))
	if (TRUE_VALUES.has(normalized)) return true
	if (FALSE_VALUES.has(normalized)) return false
	return null
}

export function parseNumber(value: string): number | null {
	if (!Str.trim(value)) return null
	const parsed = Number(value)
	if (!Number.isFinite(parsed)) return null
	return parsed
}

export function splitCsv(input: string): string[] {
	return Arr.filter(
		Arr.map(Str.split(",")(input), (item) => Str.trim(item)),
		Boolean,
	)
}

/**
 * Split an expression on a whitespace-delimited, case-insensitive keyword, but
 * only outside quoted values and parentheses, so `"buy and sell"` and
 * `(a = 1 OR b = 2)` are never mis-split.
 */
function splitOnKeyword(expression: string, keyword: "AND" | "OR"): string[] {
	const separatorPattern = new RegExp(`^\\s+${keyword}\\s+`, "i")
	const parts: string[] = []
	let start = 0
	let depth = 0
	let quote: '"' | "'" | null = null
	for (let i = 0; i < expression.length; i = Num.increment(i)) {
		const char = expression[i]
		if (quote !== null) {
			if (char === quote) quote = null
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			continue
		}
		if (char === "(") depth = Num.increment(depth)
		else if (char === ")") depth = Num.ReducerMax.combine(0, Num.decrement(depth))
		else if (depth === 0 && (char === " " || char === "\t" || char === "\n" || char === "\r")) {
			const separator = separatorPattern.exec(Str.slice(i)(expression))
			if (separator) {
				parts.push(Str.slice(start, i)(expression))
				i = Num.sum(i, Num.decrement(separator[0].length))
				start = Num.increment(i)
			}
		}
	}
	parts.push(Str.slice(start)(expression))
	return Arr.filter(
		Arr.map(parts, (part) => Str.trim(part)),
		Boolean,
	)
}

/**
 * Split a where-clause expression into its `AND`-joined clauses. A
 * parenthesized `(a OR b)` group stays one clause.
 */
export function splitWhereClause(expression: string): string[] {
	return splitOnKeyword(expression, "AND")
}

/** A value holding both quote kinds: no quoted literal reads back as it. */
export const hasNoWhereSpelling = (value: string): boolean =>
	Str.includes('"')(value) && Str.includes("'")(value)

/**
 * A value as the quoted literal the grammar above reads back verbatim. The
 * grammar has no escape character, so the quote is the one the value does not
 * contain. A value carrying both kinds cannot be spelled at all; it is emitted
 * as-is so the parser rejects the clause visibly instead of a quietly altered
 * value matching something else.
 */
export function quoteWhereValue(value: string): string {
	if (!Str.includes('"')(value)) return `"${value}"`
	if (!Str.includes("'")(value)) return `'${value}'`
	return `"${value}"`
}

export interface ParseWhereClauseResult {
	clauses: readonly ParsedClause[]
	/**
	 * `(a OR b OR ...)` groups, each AND-ed with `clauses` and with each other.
	 * Only filled when the caller passes `orGroups: true`; otherwise a group is
	 * reported as unsupported, so a consumer that cannot apply one never drops
	 * it silently.
	 */
	groups: readonly (readonly ParsedClause[])[]
	warnings: readonly WhereClauseParseWarning[]
}

export interface ParseWhereClauseOptions {
	readonly orGroups?: boolean
}

const isParseWarning = Schema.is(WhereClauseParseWarning)

const unsupported = (part: string) =>
	new WhereClauseParseWarning({ message: `Unsupported clause syntax ignored: ${part}`, clause: part })

/** An unquoted capture that starts with a quote: the closing one is missing. */
const opensQuote = (token: string | undefined): boolean =>
	Option.exists(
		Option.fromNullishOr(token),
		(text) => Str.startsWith('"')(text) || Str.startsWith("'")(text),
	)

/** A clause match with its leading key group trimmed, or `null` when the regex does not match. */
const matchOrNull = (text: string, regex: RegExp): (RegExpMatchArray & { readonly key: string }) | null => {
	const match = Option.getOrNull(Str.match(regex)(text))
	const key = match?.[1]
	return match === null || key === undefined ? null : Object.assign(match, { key: Str.trim(key) })
}

/** One `key op value` clause, or the warning explaining why it is not one. */
function parseSimpleClause(part: string): ParsedClause | WhereClauseParseWarning {
	// Match negated operators first so the shorter prefix cannot consume them.
	const notExistsMatch = matchOrNull(part, /^([a-zA-Z0-9_.-]+)\s+!\s*exists$/i)
	if (notExistsMatch) {
		return {
			key: Str.toLowerCase(notExistsMatch.key),
			rawKey: notExistsMatch.key,
			operator: "!exists",
			value: "",
		}
	}

	const existsMatch = matchOrNull(part, /^([a-zA-Z0-9_.-]+)\s+exists$/i)
	if (existsMatch) {
		return {
			key: Str.toLowerCase(existsMatch.key),
			rawKey: existsMatch.key,
			operator: "exists",
			value: "",
		}
	}

	const notContainsMatch = matchOrNull(
		part,
		/^([a-zA-Z0-9_.-]+)\s+!\s*contains\s+(?:"([^"]*)"|'([^']*)'|([^\s]+))$/i,
	)
	if (notContainsMatch) {
		return {
			key: Str.toLowerCase(notContainsMatch.key),
			rawKey: notContainsMatch.key,
			operator: "!contains",
			// As written, like `=` and `has`: the spaces inside a quoted value are searched for too.
			value: notContainsMatch[2] ?? notContainsMatch[3] ?? notContainsMatch[4] ?? "",
		}
	}

	const containsMatch = matchOrNull(
		part,
		/^([a-zA-Z0-9_.-]+)\s+contains\s+(?:"([^"]*)"|'([^']*)'|([^\s]+))$/i,
	)
	if (containsMatch) {
		return {
			key: Str.toLowerCase(containsMatch.key),
			rawKey: containsMatch.key,
			operator: "contains",
			value: containsMatch[2] ?? containsMatch[3] ?? containsMatch[4] ?? "",
		}
	}

	// Array membership: the attribute holds a JSON array and `value` is one of its elements.
	const notHasMatch = matchOrNull(part, /^([a-zA-Z0-9_.-]+)\s+!\s*has\s+(?:"([^"]*)"|'([^']*)'|([^\s]+))$/i)
	if (notHasMatch) {
		if (opensQuote(notHasMatch[4])) {
			return new WhereClauseParseWarning({ message: `Unclosed quote in clause: ${part}`, clause: part })
		}
		return {
			key: Str.toLowerCase(notHasMatch.key),
			rawKey: notHasMatch.key,
			operator: "!has",
			// An element is compared whole, so the spaces inside a quoted value are part of it.
			value: notHasMatch[2] ?? notHasMatch[3] ?? notHasMatch[4] ?? "",
		}
	}

	const hasMatch = matchOrNull(part, /^([a-zA-Z0-9_.-]+)\s+has\s+(?:"([^"]*)"|'([^']*)'|([^\s]+))$/i)
	if (hasMatch) {
		if (opensQuote(hasMatch[4])) {
			return new WhereClauseParseWarning({ message: `Unclosed quote in clause: ${part}`, clause: part })
		}
		return {
			key: Str.toLowerCase(hasMatch.key),
			rawKey: hasMatch.key,
			operator: "has",
			value: hasMatch[2] ?? hasMatch[3] ?? hasMatch[4] ?? "",
		}
	}

	const compMatch = matchOrNull(
		part,
		/^([a-zA-Z0-9_.-]+)\s*(!=|<=|>=|<|>|=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))$/,
	)
	if (compMatch) {
		if (opensQuote(compMatch[5])) {
			return new WhereClauseParseWarning({ message: `Unclosed quote in clause: ${part}`, clause: part })
		}
		return {
			key: Str.toLowerCase(compMatch.key),
			rawKey: compMatch.key,
			operator: compMatch[2] as Operator,
			// A quoted value is compared as written: stored text keeps its own spaces.
			value: compMatch[3] ?? compMatch[4] ?? compMatch[5] ?? "",
		}
	}

	return unsupported(part)
}

/** The inside of `( ... )` when the parentheses wrap the whole part, else undefined. */
function unwrapParentheses(part: string): string | undefined {
	if (!Str.startsWith("(")(part) || !Str.endsWith(")")(part)) return undefined
	let depth = 0
	let quote: '"' | "'" | null = null
	for (let i = 0; i < part.length; i = Num.increment(i)) {
		const char = part[i]
		if (quote !== null) {
			if (char === quote) quote = null
			continue
		}
		if (char === '"' || char === "'") quote = char
		else if (char === "(") depth = Num.increment(depth)
		else if (char === ")") {
			depth = Num.decrement(depth)
			// Closed before the end: `(a) AND (b)`-shaped, not one wrapped group.
			if (depth === 0 && i !== Num.decrement(part.length)) return undefined
		}
	}
	return depth === 0 ? Str.trim(Str.slice(1, -1)(part)) : undefined
}

export function parseWhereClause(
	expression: string,
	options: ParseWhereClauseOptions = {},
): ParseWhereClauseResult {
	const trimmed = Str.trim(expression)
	if (!trimmed) {
		return { clauses: [], groups: [], warnings: [] }
	}

	const clauses: ParsedClause[] = []
	const groups: ParsedClause[][] = []
	const warnings: WhereClauseParseWarning[] = []

	for (const part of splitWhereClause(trimmed)) {
		const inner = unwrapParentheses(part)
		if (inner === undefined) {
			const parsed = parseSimpleClause(part)
			if (isParseWarning(parsed)) warnings.push(parsed)
			else clauses.push(parsed)
			continue
		}

		// One level of `(a OR b OR ...)`; AND or nesting inside the group is not
		// part of the grammar.
		const members = splitOnKeyword(inner, "OR")
		if (members.length === 1) {
			const parsed = parseSimpleClause(inner)
			if (isParseWarning(parsed)) warnings.push(unsupported(part))
			else clauses.push(parsed)
			continue
		}
		if (!options.orGroups) {
			warnings.push(unsupported(part))
			continue
		}
		const parsedMembers = Arr.map(members, parseSimpleClause)
		const valid = Arr.filter(parsedMembers, (m): m is ParsedClause => !isParseWarning(m))
		if (valid.length !== parsedMembers.length) {
			warnings.push(
				new WhereClauseParseWarning({
					message: `OR group ignored: every member must be a single clause, without AND or nested parentheses: ${part}`,
					clause: part,
				}),
			)
			continue
		}
		groups.push(valid)
	}

	return { clauses, groups, warnings }
}
