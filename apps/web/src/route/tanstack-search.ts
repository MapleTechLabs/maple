import { Option, Predicate, Record, Schema, SchemaGetter, Array as Arr } from "effect"

const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const decodeFullJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** JSON text opens with one of these after whitespace; any other string skips the throwing parse. */
const JSON_START = /^\s*[-\d{["tfn]/

const decodeJson = (raw: string): Option.Option<Schema.Json> =>
	JSON_START.test(raw) ? decodeFullJson(raw) : Option.none()

// TanStack Router's default search format: each value is JSON when it parses as JSON, raw
// otherwise, and a string that would parse as JSON is written quoted. Same URLs both ways.

// A number that does not print back as written (20 digits, `1e5`) stays text: a string param
// stringifies what it gets, and an id that lost its low digits would be the wrong id.
const printsBack = (raw: string) => (value: Schema.Json) =>
	!Predicate.isNumber(value) || String(value) === raw

const parseValue = (raw: string): Schema.Json =>
	Option.getOrElse(Option.filter(decodeJson(raw), printsBack(raw)), () => raw)

const isJson = (raw: string): boolean => Option.isSome(decodeJson(raw))

const stringifyValue = (value: unknown): Option.Option<string> => {
	if (value === undefined) {
		return Option.none()
	}

	if (Predicate.isString(value)) {
		return isJson(value) ? encodeJson(value) : Option.some(value)
	}

	return encodeJson(value)
}

/** A string as its raw URL value, quoted when the decoder would otherwise read it as JSON. */
export const searchText = (value: string): string => Option.getOrElse(stringifyValue(value), () => value)

const parseSearch = (record: Readonly<Record<string, string>>) => ({ search: Record.map(record, parseValue) })

const stringifySearch = (decoded: unknown): Record<string, string> =>
	Predicate.isObject(decoded) && "search" in decoded && Predicate.isObject(decoded.search)
		? Record.getSomes(Record.map(Record.fromEntries(Record.toEntries(decoded.search)), stringifyValue))
		: {}

/**
 * A query string in the order the entries are given, as TanStack writes a `search` object literal
 * (`{ t, spanId }`): the route codec writes its schema's field order instead.
 */
export const orderedSearch = (entries: ReadonlyArray<readonly [string, string | undefined]>): string => {
	const query = new URLSearchParams(
		Arr.flatMap(entries, ([key, value]) =>
			Option.toArray(Option.map(stringifyValue(value), (raw) => [key, raw])),
		),
	).toString()
	return query === "" ? "" : `?${query}`
}

const SearchRecord = Schema.Record(Schema.String, Schema.String)

/** The query codec of a route: its search schema, carried as the route's `search`. */
export const tanstackSearch = <A, I>(schema: Schema.Codec<A, I>) =>
	SearchRecord.pipe(
		Schema.decodeTo(Schema.Unknown, {
			decode: SchemaGetter.transform(parseSearch),
			encode: SchemaGetter.transform(stringifySearch),
		}),
		Schema.decodeTo(Schema.Struct({ search: schema })),
	)
