// Copies allowlisted W3C Baggage entries onto a span as attributes (`baggageAttributes`).
// Opt-in and by allowlist: baggage travels between services and can carry user data, so
// nothing is stored unless its key was named.
import { Array as Arr, Context, Fiber, Number as Num, Option, Predicate, String as Str } from "effect"
import { trySyncOrUndefined } from "./try-sync.js"

// Effect's `HttpTraceContext.CurrentBaggage` (effect 4.1.8+) and `HttpServerRequest`, addressed
// by key. A named import of the first fails to link on older Effect versions, and one of
// the second would put Effect's HTTP server module in every browser bundle.
const CurrentBaggage = Context.Reference<ReadonlyMap<string, { readonly value: string }>>(
	"effect/http/HttpTraceContext/CurrentBaggage",
	{ defaultValue: () => new Map() },
)
class ServedRequest extends Context.Service<ServedRequest, unknown>()("effect/http/HttpServerRequest") {}

// Effect starts the HTTP server span before any middleware runs, so `HttpMiddleware.baggage`
// cannot reach it: the request the fiber is serving is read directly.
const servedBaggageHeader = (fiber: Fiber.Fiber<unknown, unknown>): string | undefined => {
	const request = Option.getOrUndefined(Context.getOption(fiber.context, ServedRequest))
	if (!Predicate.hasProperty(request, "headers")) return undefined
	const headers = request.headers
	return Predicate.hasProperty(headers, "baggage") && typeof headers.baggage === "string"
		? headers.baggage
		: undefined
}

/** `key=value` of each member of a `baggage` header; member properties (after `;`) are dropped. */
const headerValues = (header: string): ReadonlyMap<string, string> => {
	const values = new Map<string, string>()
	Arr.forEach(Str.split(",")(header), (member) => {
		const pair = Arr.headNonEmpty(Str.split(";")(member))
		const found = Str.indexOf("=")(pair)
		if (Option.isNone(found)) return
		const key = Str.trim(Str.slice(0, found.value)(pair))
		const raw = Str.trim(Str.slice(Num.increment(found.value))(pair))
		if (key) values.set(key, trySyncOrUndefined(() => decodeURIComponent(raw)) ?? raw)
	})
	return values
}

/** Baggage the app put in scope wins; else the `baggage` header of the request being served. */
const baggageOf = (
	fiber: Fiber.Fiber<unknown, unknown>,
): ((key: string) => string | undefined) | undefined => {
	const current = fiber.getRef(CurrentBaggage)
	if (current.size > 0) return (key) => current.get(key)?.value
	const header = servedBaggageHeader(fiber)
	if (header === undefined || header === "") return undefined
	const values = headerValues(header)
	return (key) => values.get(key)
}

/**
 * Sets each allowlisted key the running fiber's baggage holds. Called as a span starts, so
 * an attribute the span sets itself afterwards replaces the copy.
 */
export const copyBaggageAttributes = (
	attributes: Map<string, unknown>,
	keys: ReadonlyArray<string>,
): void => {
	const fiber = Fiber.getCurrent()
	const valueOf = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(fiber), baggageOf))
	if (valueOf === undefined) return
	Arr.forEach(keys, (key) => {
		const value = valueOf(key)
		if (value !== undefined) attributes.set(key, value)
	})
}
