import { createHash } from "node:crypto"
import { encodeJson } from "./json"
import { normalizedSchemaSql } from "./store-version"
import { Number as Num, Option, pipe, Array as Arr, String as Str } from "effect"

export type LocalSchemaObjectKind = "table" | "materialized_view" | "view"

export interface LocalSchemaColumn {
	readonly name: string
	readonly type: string
	readonly defaultKind?: string
	readonly defaultExpression?: string
	readonly codec?: string
}

export interface LocalSchemaObject {
	readonly name: string
	readonly kind: LocalSchemaObjectKind
	readonly columns: ReadonlyArray<LocalSchemaColumn>
	readonly engine?: string
	readonly partitionBy?: string
	readonly orderBy?: string
	readonly ttl?: string
	readonly indexes: ReadonlyArray<string>
	/** Normalized bundled DDL for diagnostics and MV definition checks. */
	readonly definition: string
}

export interface LocalSchemaManifest {
	readonly objects: ReadonlyArray<LocalSchemaObject>
	readonly digest: string
}

export interface PhysicalSchemaObject {
	readonly name: string
	readonly kind: LocalSchemaObjectKind
	readonly columns: ReadonlyArray<LocalSchemaColumn>
	readonly engine?: string
	readonly partitionBy?: string
	readonly orderBy?: string
	readonly ttl?: string
	readonly indexes?: ReadonlyArray<string>
	readonly definition?: string
}

export interface PhysicalSchema {
	readonly objects: ReadonlyArray<PhysicalSchemaObject>
}

export interface PhysicalSchemaMismatch {
	readonly object: string
	readonly reason: string
}

const normalize = (value: string): string => Str.trim(Str.replace(/\s+/g, " ")(value))

const stripTrailingComma = (value: string): string => Str.replace(/,\s*$/, "")(Str.trim(value))

const matchingParen = (value: string, open: number): number => {
	let depth = 0
	let quote: "'" | '"' | "`" | null = null
	for (let i = open; i < value.length; i = Num.increment(i)) {
		const char = value[i]
		if (quote !== null) {
			if (char === quote && value[Num.decrement(i)] !== "\\") quote = null
			continue
		}
		if (char === "'" || char === '"' || char === "`") {
			quote = char
			continue
		}
		if (char === "(") depth = Num.increment(depth)
		if (char === ")") {
			depth = Num.decrement(depth)
			if (depth === 0) return i
		}
	}
	return -1
}

const topLevelKeyword = (declaration: string, keywords: ReadonlyArray<string>): number => {
	let depth = 0
	let quote: "'" | '"' | "`" | null = null
	for (let i = 0; i < declaration.length; i = Num.increment(i)) {
		const char = Str.slice(i, Num.increment(i))(declaration)
		if (quote !== null) {
			if (char === quote && declaration[Num.decrement(i)] !== "\\") quote = null
			continue
		}
		if (char === "'" || char === '"' || char === "`") {
			quote = char
			continue
		}
		if (char === "(") depth = Num.increment(depth)
		if (char === ")") depth = Num.decrement(depth)
		if (depth !== 0 || !/\s/.test(char)) continue
		const rest = Str.trimStart(Str.slice(i)(declaration))
		const hit = Arr.findFirst(keywords, (keyword) => new RegExp(`^${keyword}\\b`, "i").test(rest))
		if (Option.isSome(hit)) return Num.sum(i, Num.subtract(Str.slice(i)(declaration).length, rest.length))
	}
	return -1
}

const parseColumn = (line: string): LocalSchemaColumn | undefined => {
	const trimmed = Str.trim(line)
	if (/^INDEX\b/i.test(trimmed)) return undefined
	const found = Str.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/)(trimmed)
	if (Option.isNone(found)) return undefined
	const [, name, rawDeclaration] = found.value
	if (name === undefined || rawDeclaration === undefined) return undefined
	const declaration = stripTrailingComma(rawDeclaration)
	const stop = topLevelKeyword(declaration, ["DEFAULT", "MATERIALIZED", "ALIAS", "CODEC", "COMMENT"])
	const type = normalize(stop === -1 ? declaration : Str.slice(0, stop)(declaration))
	if (type.length === 0) return undefined
	const attributes = stop === -1 ? "" : Str.trim(Str.slice(stop)(declaration))
	const codecOffset = topLevelKeyword(attributes, ["CODEC"])
	const commentOffset = topLevelKeyword(attributes, ["COMMENT"])
	const defaultEnd = Arr.filter(
		[codecOffset, commentOffset, attributes.length],
		(offset) => offset >= 0,
	).sort((a, b) => Num.subtract(a, b))[0]
	const defaultClause = Str.trim(Str.slice(0, defaultEnd)(attributes))
	const defaultMatch = Str.match(/^(DEFAULT|MATERIALIZED|ALIAS)\s+(.+)$/i)(defaultClause)
	const codecClause =
		codecOffset === -1
			? undefined
			: Str.trim(Str.slice(codecOffset, commentOffset === -1 ? undefined : commentOffset)(attributes))
	return {
		name,
		type,
		...(Option.isSome(defaultMatch) &&
		defaultMatch.value[1] !== undefined &&
		defaultMatch.value[2] !== undefined
			? {
					defaultKind: Str.toUpperCase(defaultMatch.value[1]),
					defaultExpression: normalize(defaultMatch.value[2]),
				}
			: undefined),
		...(!(codecClause === undefined) ? { codec: normalize(codecClause) } : undefined),
	}
}

const splitStatements = (sql: string): ReadonlyArray<string> => {
	// The generated snapshot separates statements by blank lines. Keep a small
	// quote-aware fallback for future generators that put a blank line inside a
	// view body.
	const statements: string[] = []
	const beginsCreate = (value: string): boolean =>
		/^(?:\s*--[^\n]*\n)*\s*CREATE\s+(?:TABLE|MATERIALIZED\s+VIEW|VIEW)\b/i.test(value)
	let current = ""
	let quote: "'" | '"' | "`" | null = null
	for (const line of Str.split("\n")(sql)) {
		current += `${line}\n`
		for (let i = 0; i < line.length; i = Num.increment(i)) {
			const char = Str.slice(i, Num.increment(i))(line)
			if (quote !== null) {
				if (char === quote && line[Num.decrement(i)] !== "\\") quote = null
				continue
			}
			// The rest of a `--` line is prose, and prose has apostrophes. Reading
			// one as an opening quote leaves the splitter "inside a string" for the
			// rest of the file, which silently fuses every remaining statement into
			// one — the manifest then just loses the objects instead of failing.
			if (char === "-" && line[Num.increment(i)] === "-") break
			if (char === "'" || char === '"' || char === "`") quote = char
		}
		if (quote === null && /^\s*$/.test(line) && Str.trim(current).length > 0) {
			const candidate = Str.trim(current)
			if (beginsCreate(candidate)) {
				statements.push(Str.replace(/;\s*$/, "")(candidate))
				current = ""
			}
		}
	}
	if (Str.trim(current).length > 0) {
		const candidate = Str.trim(current)
		if (beginsCreate(candidate)) {
			statements.push(Str.replace(/;\s*$/, "")(candidate))
		}
	}
	return statements
}

const firstGroup = (value: string, pattern: RegExp): string | undefined =>
	Option.getOrUndefined(Str.match(pattern)(value))?.[1]

const parseStatement = (raw: string): LocalSchemaObject | undefined => {
	const statement = Str.trim(Str.replace(/--[^\n]*/g, "")(raw))
	const table = Str.match(/^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/i)(statement)
	const materialized = Str.match(
		/^CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/i,
	)(statement)
	const view = Str.match(/^CREATE\s+VIEW\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/i)(statement)
	const found = pipe(
		table,
		Option.orElse(() => materialized),
		Option.orElse(() => view),
	)
	if (Option.isNone(found)) return undefined
	const match = found.value
	const kind: LocalSchemaObjectKind = Option.isSome(table)
		? "table"
		: Option.isSome(materialized)
			? "materialized_view"
			: "view"
	const name = match[1]
	if (name === undefined) return undefined
	const open = Option.getOrElse(
		Option.map(Str.indexOf("(")(Str.slice(match[0].length)(statement)), (at) =>
			Num.sum(at, match[0].length),
		),
		() => -1,
	)
	const close = open === -1 ? -1 : matchingParen(statement, open)
	const columns =
		Option.isSome(table) && open !== -1 && close !== -1
			? Arr.filter(
					Arr.map(Str.split("\n")(Str.slice(Num.increment(open), close)(statement)), parseColumn),
					(column): column is LocalSchemaColumn => column !== undefined,
				)
			: []
	const clause = close === -1 ? statement : Str.slice(Num.increment(close))(statement)
	const engine = firstGroup(clause, /\bENGINE\s*=\s*([A-Za-z_][A-Za-z0-9_]*)/i)
	const partitionBy = firstGroup(
		clause,
		/\bPARTITION\s+BY\s+(.+?)(?=\bORDER\s+BY\b|\bPRIMARY\s+KEY\b|\bTTL\b|\bSETTINGS\b|$)/is,
	)
	const orderBy = firstGroup(clause, /\bORDER\s+BY\s+(.+?)(?=\bPRIMARY\s+KEY\b|\bTTL\b|\bSETTINGS\b|$)/is)
	const ttl = firstGroup(clause, /\bTTL\s+(.+?)(?=\bSETTINGS\b|$)/is)
	const indexes = Arr.flatMap(
		Arr.fromIterable(Str.matchAll(/^\s*INDEX\s+([A-Za-z_][A-Za-z0-9_]*)\b/gim)(statement)),
		(index) => (index[1] === undefined ? [] : [index[1]]),
	)
	return {
		name,
		kind,
		columns,
		...(!(engine === undefined) ? { engine: normalize(engine) } : undefined),
		...(!(partitionBy === undefined) ? { partitionBy: normalize(partitionBy) } : undefined),
		...(!(orderBy === undefined) ? { orderBy: normalize(orderBy) } : undefined),
		...(!(ttl === undefined) ? { ttl: normalize(ttl) } : undefined),
		indexes,
		definition: normalize(statement),
	}
}

export const buildLocalSchemaManifest = (schemaSql: string): LocalSchemaManifest => {
	const objects = Arr.filter(
		Arr.map(splitStatements(schemaSql), parseStatement),
		(object): object is LocalSchemaObject => object !== undefined,
	).sort((a, b) => Str.localeCompare(b.name)(a.name))
	const stable = encodeJson(objects)
	return {
		objects,
		digest: createHash("sha256").update(stable).digest("hex"),
	}
}

/** Raise the bundled raw-telemetry TTLs to a configured retention floor.
 *
 * `--minimum-raw-telemetry-retention-days` alters those TTLs in place on the
 * opened store, so the physical definitions legitimately differ from the
 * bundled DDL. Verification compares against this derived manifest instead, and
 * still fails when the physical TTL is anything other than the floored value.
 * The digest is deliberately carried over unchanged: this manifest is a
 * comparison target, not a new schema identity. */
export const withRawTelemetryRetentionFloor = (
	manifest: LocalSchemaManifest,
	tables: ReadonlyArray<string>,
	days: number,
): LocalSchemaManifest => {
	const floored = new Set(tables)
	return {
		...manifest,
		objects: Arr.map(manifest.objects, (object) => {
			if (!floored.has(object.name) || object.ttl === undefined) return object
			const ttl = object.ttl
			const interval = /\bINTERVAL\s+(\d+)\s+DAY\b/i
			const raised = Option.match(Str.match(interval)(ttl), {
				onNone: () => ttl,
				onSome: (match) =>
					Number(match[1]) >= days ? ttl : Str.replace(interval, `INTERVAL ${days} DAY`)(ttl),
			})
			return raised === ttl ? object : { ...object, ttl: raised }
		}),
	}
}

export const normalizedDefinition = (value: string): string => normalizedSchemaSql(value)

const normalizeType = (value: string): string => Str.replace(/\s*,\s*/g, ", ")(normalize(value))

const compareColumnAttribute = (actual: string | undefined, expected: string | undefined): boolean =>
	actual === undefined && expected === undefined
		? true
		: normalizeComparable(actual) === normalizeComparable(expected)

const normalizeComparable = (value: string | undefined): string | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(value), (value) =>
			(() => {
				const normalized = Str.replace(
					/\btoIntervalHour\((\d+)\)/g,
					"INTERVAL $1 HOUR",
				)(
					Str.replace(
						/\btoIntervalMonth\((\d+)\)/g,
						"INTERVAL $1 MONTH",
					)(
						Str.replace(
							/\btoIntervalDay\((\d+)\)/g,
							"INTERVAL $1 DAY",
						)(Str.replace(/\s*,\s*/g, ", ")(normalize(value))),
					),
				)
				if (
					normalized.length >= 2 &&
					Str.startsWith("(")(normalized) &&
					Str.endsWith(")")(normalized)
				) {
					return Str.trim(Str.slice(1, -1)(normalized))
				}
				return normalized
			})(),
		),
	)

/** Compare two column expressions. ClickHouse re-renders what it stores —
 * parenthesising sub-expressions and rewriting float literals (`1.0` -> `1.`) —
 * so a bundled DEFAULT and the reported one differ textually while meaning the
 * same thing. With a parser available both sides are rendered before
 * comparison; without one this degrades to whitespace normalization. */
const compareExpression = (
	actual: string | undefined,
	expected: string | undefined,
	normalizeSql?: (sql: string) => string | undefined,
): boolean => {
	if (compareColumnAttribute(actual, expected)) return true
	if (normalizeSql === undefined || actual === undefined || expected === undefined) return false
	const renderedActual = normalizeSql(`SELECT ${actual}`)
	const renderedExpected = normalizeSql(`SELECT ${expected}`)
	return renderedActual !== undefined && renderedActual === renderedExpected
}

/** Extract a view body — everything from the `AS` that introduces the query.
 * The bundled DDL and the definition ClickHouse reports back differ in database
 * qualification and in the injected column list, so only the query itself can
 * be compared across the two representations. */
export const viewBody = (definition: string): string | undefined => {
	const found = Str.match(/\bAS\s+(?=WITH\b|SELECT\b|\()/i)(definition)
	if (Option.isNone(found) || found.value.index === undefined) return undefined
	return Str.slice(Num.sum(found.value.index, found.value[0].length))(definition)
}

/** Compare a bundled structural manifest with an inspected chDB schema. This
 * is deliberately data-only so migration and startup can share the same
 * fail-closed gate and unit tests do not require native libchdb.
 *
 * `normalizeSql` renders a view body through a parser so the bundled
 * source text and ClickHouse's own rewritten text become comparable. Without
 * one, materialized-view bodies are only checked for parity after generic
 * whitespace normalization, which the two representations rarely satisfy. */
export const comparePhysicalSchema = (
	expected: LocalSchemaManifest,
	actual: PhysicalSchema,
	normalizeSql?: (sql: string) => string | undefined,
): ReadonlyArray<PhysicalSchemaMismatch> => {
	const actualByName = new Map(Arr.map(actual.objects, (object) => [object.name, object]))
	const mismatches: PhysicalSchemaMismatch[] = []
	for (const desired of expected.objects) {
		const found = actualByName.get(desired.name)
		if (!found) {
			mismatches.push({ object: desired.name, reason: `missing ${desired.kind}` })
			continue
		}
		if (found.kind !== desired.kind) {
			mismatches.push({ object: desired.name, reason: `expected ${desired.kind}, found ${found.kind}` })
			continue
		}
		if (desired.kind === "table") {
			const foundColumns = new Map(Arr.map(found.columns, (column) => [column.name, column.type]))
			for (const column of desired.columns) {
				const actualType = foundColumns.get(column.name)
				if (actualType === undefined) {
					mismatches.push({ object: desired.name, reason: `missing column ${column.name}` })
				} else if (normalizeType(actualType) !== normalizeType(column.type)) {
					mismatches.push({
						object: desired.name,
						reason: `column ${column.name} has type ${actualType}; expected ${column.type}`,
					})
				}
			}
			for (const column of desired.columns) {
				const match = Arr.findFirst(found.columns, (candidate) => candidate.name === column.name)
				if (Option.isNone(match)) continue
				const actual = match.value
				if (!compareColumnAttribute(actual.defaultKind, column.defaultKind)) {
					mismatches.push({
						object: desired.name,
						reason: `column ${column.name} default kind differs`,
					})
				}
				if (!compareExpression(actual.defaultExpression, column.defaultExpression, normalizeSql)) {
					mismatches.push({
						object: desired.name,
						reason: `column ${column.name} default expression differs`,
					})
				}
				if (column.codec !== undefined && !compareColumnAttribute(actual.codec, column.codec)) {
					mismatches.push({ object: desired.name, reason: `column ${column.name} codec differs` })
				}
			}
			const desiredColumns = new Set(Arr.map(desired.columns, (column) => column.name))
			for (const column of found.columns) {
				if (!desiredColumns.has(column.name)) {
					mismatches.push({ object: desired.name, reason: `unexpected column ${column.name}` })
				}
			}
		}
		if (
			desired.engine !== undefined &&
			normalizeComparable(found.engine) !== normalizeComparable(desired.engine)
		) {
			mismatches.push({
				object: desired.name,
				reason: `engine differs (${found.engine} vs ${desired.engine})`,
			})
		}
		for (const [label, wanted, got] of [
			["partition key", desired.partitionBy, found.partitionBy],
			["sorting key", desired.orderBy, found.orderBy],
			["TTL", desired.ttl, found.ttl],
		] as const) {
			if (wanted !== undefined && normalizeComparable(got) !== normalizeComparable(wanted)) {
				mismatches.push({ object: desired.name, reason: `${label} differs (${got} vs ${wanted})` })
			}
		}
		if (found.indexes !== undefined) {
			const actualIndexes = new Set(found.indexes)
			for (const index of desired.indexes) {
				if (!actualIndexes.has(index))
					mismatches.push({ object: desired.name, reason: `missing index ${index}` })
			}
			for (const index of actualIndexes) {
				if (!desired.indexes.includes(index))
					mismatches.push({ object: desired.name, reason: `unexpected index ${index}` })
			}
		}
		if (desired.kind === "materialized_view" && found.definition !== undefined) {
			const expectedBody = viewBody(desired.definition)
			const actualBody = viewBody(found.definition)
			if (expectedBody !== undefined && expectedBody.length > 0) {
				if (actualBody === undefined) {
					mismatches.push({
						object: desired.name,
						reason: "materialized-view has no readable body",
					})
				} else if (normalizeSql === undefined) {
					// No parser available: fall back to whitespace-normalized containment,
					// which only catches gross drift.
					if (!Str.includes(normalizedDefinition(expectedBody))(normalizedDefinition(actualBody)))
						mismatches.push({
							object: desired.name,
							reason: "materialized-view definition differs",
						})
				} else {
					const wanted = normalizeSql(expectedBody)
					const got = normalizeSql(actualBody)
					if (wanted === undefined || got === undefined) {
						mismatches.push({
							object: desired.name,
							reason: "materialized-view definition could not be parsed for comparison",
						})
					} else if (wanted !== got) {
						mismatches.push({
							object: desired.name,
							reason: "materialized-view definition differs",
						})
					}
				}
			}
		}
	}
	const expectedNames = new Set(Arr.map(expected.objects, (object) => object.name))
	for (const object of actual.objects) {
		if (!expectedNames.has(object.name)) {
			mismatches.push({ object: object.name, reason: `unexpected ${object.kind}` })
		}
	}
	return mismatches
}

/** Retention in days from a TTL clause, e.g. `toDate(Timestamp) + INTERVAL 30 DAY`
 * or the `toIntervalDay(30)` form ClickHouse renders back. */
export const ttlDaysFromDefinition = (definition: string): number | null => {
	return pipe(
		Str.match(/\bTTL\b[\s\S]*?\bINTERVAL\s+(\d+)\s+DAY\b/i)(definition),
		Option.orElse(() => Str.match(/\bTTL\b[\s\S]*?\btoIntervalDay\((\d+)\)/i)(definition)),
		Option.flatMap((match) => Option.fromUndefinedOr(match[1])),
		Option.match({ onNone: () => null, onSome: (days) => Number(days) }),
	)
}
