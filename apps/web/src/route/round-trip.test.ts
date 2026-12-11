import {
	Arbitrary,
	Array as Arr,
	Effect,
	Option,
	Order,
	Predicate,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { describe, expect, test } from "vitest"
import { AppRoute, hrefOf, urlToAppRoute } from "./index"
import { fromString } from "./url"

/** A route as JSON with its keys sorted, to compare two routes. */
const canonicalJson = (route: AppRoute): string =>
	JSON.stringify(route, (_key, entry: unknown) =>
		Predicate.isObject(entry) && !Arr.isArray(entry)
			? Rec.fromEntries(
					Arr.sort(
						Rec.toEntries(entry),
						Order.mapInput(Order.String, (pair: readonly [string, unknown]) => pair[0]),
					),
				)
			: entry,
	)

const parse = (href: string) => Option.map(fromString(`https://app.test${href}`), urlToAppRoute)

/** A lone UTF-16 surrogate as JSON escapes it: no URL can carry one (the URL parser makes it U+FFFD). */
const LONE_SURROGATE_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/gi

/** Path fields read with their own codec and no percent-decoding: ids, which are URL-safe. */
const RAW_SEGMENTS: ReadonlySet<string> = new Set([
	"dashboardId",
	"incidentId",
	"issueId",
	"ruleId",
	"runId",
	"targetId",
])

/** Path fields that take the rest of the path, slashes included, but no empty pieces. */
const REST_SEGMENTS: ReadonlySet<string> = new Set(["userId", "name"])

const nonEmptyOr = (value: string) => (value === "" ? "x" : value)

/** A path value a URL can address: not empty, and not a dot segment the URL resolves away. */
const addressable = (key: string, value: string): string => {
	if (RAW_SEGMENTS.has(key)) return nonEmptyOr(Str.replace(/[^A-Za-z0-9_-]/g, "")(value))
	const piece = (part: string) => (part === "." || part === ".." ? `x${part}` : part)
	if (REST_SEGMENTS.has(key))
		return nonEmptyOr(Arr.join(Arr.map(Arr.filter(Str.split("/")(value), Str.isNonEmpty), piece), "/"))
	return value === "" ? "x" : piece(value)
}

const Fields = Schema.Record(Schema.String, Schema.Unknown)

/** A number as a URL can carry it: `NaN` and the infinities print as text and never read back. */
const finite = (_key: string, entry: unknown): unknown =>
	Predicate.isNumber(entry) && !Number.isFinite(entry) ? 0 : entry

/** `route` with only the strings and numbers a URL can carry. */
const carried = (route: AppRoute): AppRoute => {
	const json = Str.replace(LONE_SURROGATE_ESCAPE, "\\ufffd")(JSON.stringify(route, finite))
	const fields = Rec.map(Schema.decodeUnknownSync(Fields)(JSON.parse(json)), (value, key) =>
		key !== "search" && Predicate.isString(value) ? addressable(key, value) : value,
	)
	return Schema.decodeUnknownSync(Schema.toType(AppRoute))(fields)
}

/** Every route tag but NotFound, which only parsing makes. */
const TAGS = Arr.filter(Rec.keys(AppRoute.cases), (tag) => tag !== "NotFound")

describe("every route prints a URL that parses back", () => {
	test.each(TAGS)("%s", async (tag) => {
		const arbitrary = Arbitrary.map(Arbitrary.schema(Schema.toType(AppRoute.cases[tag])), carried)
		const result = await Effect.runPromise(
			Arbitrary.checkEffect(
				arbitrary,
				(route) => {
					const href = hrefOf(route)
					return Option.match(parse(href), {
						onNone: () => false,
						// A literal route listed first may claim a param value (`/infra/hosts`): the URL still
						// prints back the same.
						onSome: (parsed) =>
							parsed._tag === route._tag
								? canonicalJson(parsed) === canonicalJson(route)
								: hrefOf(parsed) === href,
					})
				},
				{ seed: 42, runs: 100 },
			),
		)
		expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
	})
})

describe("a URL no route matches", () => {
	test("is NotFound with its path, and prints back to it", () => {
		const parsed = parse("/no/such/page")
		expect(parsed).toEqual(Option.some(AppRoute.NotFound({ path: "/no/such/page" })))
		expect(Option.map(parsed, hrefOf)).toEqual(Option.some("/no/such/page"))
	})
})
