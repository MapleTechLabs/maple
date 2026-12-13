import {
	diffStatusPageConfig,
	StatusPageComponentPublicId,
	StatusPageConfig,
	type StatusPageConfigChanges,
} from "@maple/domain/http/v2"
import { Number as Num, Result, Schema, SchemaIssue, Array as Arr, String as Str, Option } from "effect"

// The JSON tab's document: the page as `GET …/config` returns it, and a draft parsed back.

const encodeConfigJson = Schema.encodeSync(Schema.fromJsonString(StatusPageConfig, { space: 2 }))
const encodeId = Schema.encodeSync(StatusPageComponentPublicId)

/** Pretty-printed with public ids, two-space indent; the version rides along as `if_version`. */
export const formatConfig = (config: StatusPageConfig): string => {
	const { version: _version, ...document } = config
	return encodeConfigJson(document)
}

export type DraftProblem =
	| { readonly _tag: "Syntax"; readonly message: string; readonly line: number; readonly column: number }
	| { readonly _tag: "Schema"; readonly path: string; readonly message: string }

export type DraftResult = Result.Result<
	{ readonly config: StatusPageConfig; readonly changes: StatusPageConfigChanges },
	DraftProblem
>

// Engines word (and locate) parse errors differently, so a small scanner finds the first one.

const WHITESPACE = /[ \t\n\r]*/y
const STRING = /"(?:[^"\\\n\r\t]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const LITERAL = /true|false|null/y

type Scan =
	| { readonly ok: true; readonly at: number }
	| { readonly ok: false; readonly at: number; readonly message: string }

const skip = (text: string, at: number): number => {
	WHITESPACE.lastIndex = at
	WHITESPACE.test(text)
	return WHITESPACE.lastIndex
}

const token = (pattern: RegExp, text: string, at: number): number | null => {
	pattern.lastIndex = at
	return pattern.test(text) ? pattern.lastIndex : null
}

const fail = (at: number, message: string): Scan => ({ ok: false, at, message })

const scanString = (text: string, at: number): Scan => {
	const end = token(STRING, text, at)
	return end === null ? fail(at, "Unterminated or invalid string") : { ok: true, at: end }
}

/** Deeper than any status page config; past it the scan reports a problem instead of overflowing the stack. */
const MAX_DEPTH = 64

/** Members one after another in a loop, so a long array never deepens the stack. */
const scanMembers = (
	text: string,
	from: number,
	close: "}" | "]",
	member: (text: string, at: number) => Scan,
): Scan => {
	let at = from
	while (true) {
		const scanned = member(text, skip(text, at))
		if (!scanned.ok) return scanned
		const next = skip(text, scanned.at)
		if (text[next] === close) return { ok: true, at: Num.increment(next) }
		if (text[next] !== ",") return fail(next, `Expected ',' or '${close}'`)
		at = Num.increment(next)
	}
}

const scanProperty = (text: string, at: number, depth: number): Scan => {
	if (text[at] !== '"') return fail(at, "Expected a double-quoted property name")
	const key = scanString(text, at)
	if (!key.ok) return key
	const colon = skip(text, key.at)
	if (text[colon] !== ":") return fail(colon, "Expected ':' after the property name")
	return scanValue(text, skip(text, Num.increment(colon)), depth)
}

const scanValue = (text: string, at: number, depth: number): Scan => {
	const char = text[at]
	if ((char === "{" || char === "[") && depth >= MAX_DEPTH) return fail(at, "Nested too deeply")
	if (char === "{") {
		const inner = skip(text, Num.increment(at))
		return text[inner] === "}"
			? { ok: true, at: Num.increment(inner) }
			: scanMembers(text, inner, "}", (source, from) =>
					scanProperty(source, from, Num.increment(depth)),
				)
	}
	if (char === "[") {
		const inner = skip(text, Num.increment(at))
		return text[inner] === "]"
			? { ok: true, at: Num.increment(inner) }
			: scanMembers(text, inner, "]", (source, from) => scanValue(source, from, Num.increment(depth)))
	}
	if (char === '"') return scanString(text, at)
	const end = token(NUMBER, text, at) ?? token(LITERAL, text, at)
	if (end !== null) return { ok: true, at: end }
	return fail(at, at >= text.length ? "Unexpected end of the document" : "Expected a value")
}

const locate = (text: string, at: number) => {
	const before = Str.split("\n")(Str.slice(0, at)(text))
	return { line: before.length, column: Num.increment(before.at(-1)?.length ?? 0) }
}

const syntaxProblem = (text: string): DraftProblem => {
	const scanned = scanValue(text, skip(text, 0), 0)
	const end = scanned.ok ? skip(text, scanned.at) : scanned.at
	const message = scanned.ok ? "Unexpected text after the document" : scanned.message
	return { _tag: "Syntax", message, ...locate(text, Num.ReducerMin.combine(end, text.length)) }
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1()

type PathSegment = PropertyKey | { readonly key: PropertyKey }

const pathOf = (path: ReadonlyArray<PathSegment>): string =>
	Arr.reduce(
		Arr.map(path, (segment) => (typeof segment === "object" ? segment.key : segment)),
		"",
		(out, key) =>
			typeof key === "number" ? `${out}[${key}]` : out === "" ? String(key) : `${out}.${String(key)}`,
	)

const parseJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))
const decode = Schema.decodeUnknownResult(StatusPageConfig)

/** A draft decoded against the schema, unknown keys refused, then the ids the apply would refuse. */
export const parseDraft = (text: string, current: StatusPageConfig): DraftResult =>
	Result.mapError(parseJson(text), () => syntaxProblem(text)).pipe(
		Result.flatMap((value) =>
			Result.mapError(decode(value, { onExcessProperty: "error" }), (error): DraftProblem => {
				const [first] = formatIssue(error.issue).issues
				return {
					_tag: "Schema",
					path: pathOf(first?.path ?? []),
					message: first?.message ?? error.message,
				}
			}),
		),
		Result.flatMap((config): DraftResult => {
			const changes = diffStatusPageConfig(current, config)
			const [unknown] = changes.unknownIds
			if (unknown !== undefined)
				return Result.fail({
					_tag: "Schema",
					path: `components[${Option.getOrElse(
						Arr.findFirstIndex(config.components, (c) => c.id === unknown),
						() => -1,
					)}].id`,
					message: `${encodeId(unknown)} is not a component of this page. Remove the id to add a new one.`,
				})
			const [duplicate] = changes.duplicateIds
			if (duplicate !== undefined)
				return Result.fail({
					_tag: "Schema",
					path: `components[${Arr.map(config.components, (c) => c.id).lastIndexOf(duplicate)}].id`,
					message: `${encodeId(duplicate)} is listed more than once`,
				})
			return Result.succeed({ config, changes })
		}),
	)

export const problemText = (problem: DraftProblem): string =>
	problem._tag === "Syntax"
		? `Line ${problem.line}, column ${problem.column}: ${problem.message}`
		: problem.path === ""
			? problem.message
			: `${problem.path}: ${problem.message}`
