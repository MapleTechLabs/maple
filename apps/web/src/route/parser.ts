/**
 * The app's URL parser: biparsers over path segments and the query string, each parsing a URL into
 * a value and printing the value back, so one definition per route gives both `urlToAppRoute` and
 * `hrefOf`. The same model Foldkit's route module had, which this replaces.
 */
import {
	Array as Arr,
	Effect,
	flow,
	Option,
	pipe,
	Record as Rec,
	Schema,
	SchemaAST,
	String as Str,
} from "effect"
import type { Url } from "./url"

/**
 * A URL that does not match, or a value that does not print. Never leaves the parser. `pathTemplate`
 * is set when the whole path matched and only the query failed, so templates can still be read.
 */
export class RouteParseError extends Schema.TaggedError<RouteParseError>()("@maple/web/RouteParseError", {
	message: Schema.String,
	pathTemplate: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}

/**
 * The value, the segments left, and the template of the segments read: literals as they are, an
 * id or name param as `:id` (`/services/:id`), so telemetry keeps the page without customer data.
 */
export type ParseResult<A> = readonly [A, ReadonlyArray<string>, ReadonlyArray<string>]

/** What a param segment reads as in a path template. */
export const PARAM_TEMPLATE = ":id"

export type PrintState = Readonly<{
	segments: ReadonlyArray<string>
	queryParams: URLSearchParams
}>

export type Biparser<A> = {
	parse: (
		segments: ReadonlyArray<string>,
		search?: string,
	) => Effect.Effect<ParseResult<A>, RouteParseError>
	print: (value: A, state: PrintState) => Effect.Effect<PrintState, RouteParseError>
}

/** A biparser nothing can follow (`query`, a rest-of-path segment). */
export type TerminalParser<A> = Biparser<A> & { readonly __terminal: true }

export type ExtendableBiparser<A> = Biparser<A> & { readonly __terminal?: never }

export type Parser<A> = {
	parse: (
		segments: ReadonlyArray<string>,
		search?: string,
	) => Effect.Effect<ParseResult<A>, RouteParseError>
}

/** `build`'s argument: the route's fields without its tag, optional when it has none. */
type BuildFn<A> = A extends { _tag: string }
	? keyof Omit<A, "_tag"> extends never
		? (value?: Omit<A, "_tag">) => string
		: (value: Omit<A, "_tag">) => string
	: never

/** One route: prints a URL from its fields, and parses a URL into the route. */
export type Router<A> = BuildFn<A> & Parser<A> & { build: BuildFn<A> }

const fail = (message: string) => Effect.fail(new RouteParseError({ message }))

const pathToSegments = flow(Str.split("/"), Arr.filter(Str.isNonEmpty))

/** One fixed segment. */
export const literal = (segment: string): Biparser<{}> => ({
	parse: (segments) =>
		Arr.matchLeft(segments, {
			onEmpty: () => fail(`Expected '${segment}'`),
			onNonEmpty: (head, tail): Effect.Effect<ParseResult<{}>, RouteParseError> =>
				head === segment ? Effect.succeed([{}, tail, [segment]]) : fail(`Expected '${segment}'`),
		}),
	print: (_, state) => Effect.succeed({ ...state, segments: [...state.segments, segment] }),
})

const isLiteralAst = (ast: SchemaAST.AST): boolean =>
	SchemaAST.isLiteral(ast) || (SchemaAST.isUnion(ast) && Arr.every(ast.types, SchemaAST.isLiteral))

/**
 * One segment decoded with `schema` into `name`, encoded back when printing. A literal schema (a
 * hub section) keeps its value in the path template; any other param reads as `:id`.
 */
export const schemaSegment = <K extends string, A, I extends string>(
	name: K,
	schema: Schema.Codec<A, I>,
): Biparser<Record<K, A>> => {
	const decode = Schema.decodeUnknownEffect(schema)
	const encode = Schema.encodeEffect(schema)
	const isNamedPage = isLiteralAst(SchemaAST.toType(schema.ast))
	return {
		parse: (segments) =>
			Arr.matchLeft(segments, {
				onEmpty: () => fail(`Expected ${name}`),
				onNonEmpty: (head, tail) =>
					Effect.mapBoth(decode(head), {
						onFailure: (error) =>
							new RouteParseError({ message: `Invalid ${name}: ${error.message}` }),
						onSuccess: (value): ParseResult<Record<K, A>> => [
							Rec.singleton(name, value),
							tail,
							[isNamedPage ? head : PARAM_TEMPLATE],
						],
					}),
			}),
		print: (value, state) =>
			Effect.mapBoth(encode(value[name]), {
				onFailure: (error) =>
					new RouteParseError({ message: `Couldn't encode ${name}: ${error.message}` }),
				onSuccess: (segment) => ({ ...state, segments: [...state.segments, segment] }),
			}),
	}
}

/** The bare `/`. */
export const root: Biparser<{}> = {
	parse: (segments) =>
		Arr.isReadonlyArrayEmpty(segments) ? Effect.succeed([{}, [], []]) : fail("Expected root path"),
	print: (_, state) => Effect.succeed(state),
}

/** `parserA` then `parserB` on what it left, their values merged. */
export function slash<A extends Record<string, unknown>, B extends Record<string, unknown>>(
	parserB: TerminalParser<A>,
): (parserA: ExtendableBiparser<B>) => TerminalParser<B & A>
export function slash<A extends Record<string, unknown>, B extends Record<string, unknown>>(
	parserB: Biparser<A>,
): (parserA: ExtendableBiparser<B>) => Biparser<B & A>
export function slash<A extends Record<string, unknown>, B extends Record<string, unknown>>(
	parserB: Biparser<A>,
) {
	return (parserA: Biparser<B>) => ({
		parse: (segments: ReadonlyArray<string>, search?: string) =>
			Effect.flatMap(parserA.parse(segments, search), ([valueA, remainingA, templateA]) =>
				Effect.map(
					parserB.parse(remainingA, search),
					([valueB, remainingB, templateB]): ParseResult<B & A> => [
						{ ...valueA, ...valueB },
						remainingB,
						Arr.appendAll(templateA, templateB),
					],
				),
			),
		print: (value: B & A, state: PrintState) =>
			Effect.flatMap(parserA.print(value, state), (next) => parserB.print(value, next)),
	})
}

/** The query string decoded with `schema` and merged into the path's value; set back when printing. */
export const query =
	<A, I extends Readonly<Record<string, string>>>(schema: Schema.Codec<A, I>) =>
	<B extends Record<string, unknown>>(parser: Biparser<B>): TerminalParser<B & A> => {
		const decode = Schema.decodeUnknownEffect(schema)
		const encode = Schema.encodeEffect(schema)
		return {
			__terminal: true,
			parse: (segments, search) =>
				Effect.flatMap(parser.parse(segments, search), ([pathValue, remaining, template]) =>
					Effect.mapBoth(decode(Rec.fromEntries(new URLSearchParams(search ?? "").entries())), {
						onFailure: (error) => {
							const message = `Query parameter validation failed: ${error.message}`
							return Arr.isReadonlyArrayEmpty(remaining)
								? new RouteParseError({ message, pathTemplate: template })
								: new RouteParseError({ message })
						},
						onSuccess: (queryValue): ParseResult<B & A> => [
							{ ...pathValue, ...queryValue },
							remaining,
							template,
						],
					}),
				),
			print: (value, state) =>
				Effect.flatMap(parser.print(value, state), (next) =>
					Effect.mapBoth(encode(value), {
						onFailure: (error) =>
							new RouteParseError({
								message: `Couldn't encode the query parameters: ${error.message}`,
							}),
						onSuccess: (queryValue) => {
							const params = new URLSearchParams(next.queryParams)
							Arr.forEach(Rec.toEntries(queryValue), ([key, entry]) => params.set(key, entry))
							return { ...next, queryParams: params }
						},
					}),
				),
		}
	}

/** A parse that used every segment; anything left over is no match. */
const complete = <A>(result: ParseResult<A>): Effect.Effect<ParseResult<A>, RouteParseError> =>
	Arr.isReadonlyArrayEmpty(result[1])
		? Effect.succeed(result)
		: fail(`Unexpected remaining segments: ${Arr.join(result[1], "/")}`)

type InferParsed<P> = P extends Parser<infer A> ? A : never

/** A `oneOf` parser, with the routes it tries in order. */
export type OneOf<A> = Parser<A> & { readonly parsers: ReadonlyArray<Parser<unknown>> }

/** The first parser that matches the whole path, in order. */
export function oneOf<Parsers extends ReadonlyArray<Parser<unknown>>>(
	...parsers: Parsers
): OneOf<InferParsed<Parsers[number]>>
export function oneOf(...parsers: ReadonlyArray<Parser<unknown>>): OneOf<unknown> {
	return {
		parsers,
		parse: (segments, search) =>
			Arr.isReadonlyArrayNonEmpty(parsers)
				? Effect.firstSuccessOf(
						Arr.map(parsers, (parser) =>
							Effect.flatMap(parser.parse(segments, search), complete),
						),
					)
				: fail(`No parsers provided for path: /${Arr.join(segments, "/")}`),
	}
}

/** `parser`'s URL as `/a/b?query`. */
const buildUrl =
	<A>(parser: Biparser<A>) =>
	(value: A): string =>
		parser.print(value, { segments: [], queryParams: new URLSearchParams() }).pipe(
			Effect.map((state) => {
				const path = `/${Arr.join(state.segments, "/")}`
				const search = state.queryParams.toString()
				return search === "" ? path : `${path}?${search}`
			}),
			Effect.runSync,
		)

/** `parser`'s value made into the route by `constructor`: the route's router. */
export function mapTo<T>(constructor: { make: () => T }): (parser: Biparser<{}>) => Router<T>
export function mapTo<A, T>(constructor: { make: (data: A) => T }): (parser: Biparser<A>) => Router<T>
export function mapTo<A, T>(constructor: { make: (data: A) => T }) {
	return (parser: Biparser<A>) => {
		const build = buildUrl(parser)
		return Object.assign(build, {
			parse: (segments: ReadonlyArray<string>, search?: string) =>
				Effect.map(parser.parse(segments, search), ([value, remaining, template]): ParseResult<T> => [
					constructor.make(value),
					remaining,
					template,
				]),
			build,
		})
	}
}

/** `url` as the route `parser` reads, or `notFound` with its path. */
export const parseUrlWithFallback =
	<A, B>(parser: Parser<A>, notFound: { make: (data: { path: string }) => B }) =>
	(url: Url): A | B =>
		pipe(
			parser.parse(pathToSegments(url.pathname), Option.getOrUndefined(url.search)),
			Effect.flatMap(complete),
			Effect.map(([value]): A | B => value),
			Effect.orElseSucceed(() => notFound.make({ path: url.pathname })),
			Effect.runSync,
		)

const hasPathTemplate = (
	error: RouteParseError,
): error is RouteParseError & { readonly pathTemplate: ReadonlyArray<string> } =>
	error.pathTemplate !== undefined

/**
 * `pathname` as its route's path template (`/services/:id`), or `None` when no route reads it. A route
 * whose path matched but whose required query fields are missing still gives its template, so a URL
 * this already sanitized (query dropped) reads the same again. No query value reaches the template.
 */
export const pathTemplateOf =
	({ parsers }: OneOf<unknown>) =>
	(pathname: string, search?: string): Option.Option<string> => {
		const segments = pathToSegments(pathname)
		const templateOf = (parser: Parser<unknown>) =>
			pipe(
				parser.parse(segments, search),
				Effect.flatMap(complete),
				Effect.map(([, , template]) => template),
				Effect.catchIf(hasPathTemplate, (error) => Effect.succeed(error.pathTemplate)),
			)
		return Arr.isReadonlyArrayNonEmpty(parsers)
			? pipe(
					Effect.firstSuccessOf(Arr.map(parsers, templateOf)),
					Effect.map((template) => `/${Arr.join(template, "/")}`),
					Effect.option,
					Effect.runSync,
				)
			: Option.none()
	}
