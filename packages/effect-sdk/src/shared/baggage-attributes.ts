// Copies allowlisted W3C Baggage entries onto a span as attributes (`baggageAttributes`).
// Opt-in and by allowlist: baggage travels between services and can carry user data, so
// nothing is stored unless its key was named.
import { Context, Fiber, Array as Arr } from "effect"

// Effect's `HttpTraceContext.CurrentBaggage` (effect 4.1.8+), addressed by its key. Importing
// it by name would fail to link on the older Effect versions this package supports; there
// the key is never set, so this reads its empty default and the option does nothing.
const CurrentBaggage = Context.Reference<ReadonlyMap<string, { readonly value: string }>>(
	"effect/http/HttpTraceContext/CurrentBaggage",
	{ defaultValue: () => new Map() },
)

/**
 * Sets each allowlisted key the running fiber's baggage holds. Called as a span starts, so
 * an attribute the span sets itself afterwards replaces the copy.
 */
export const copyBaggageAttributes = (
	attributes: Map<string, unknown>,
	keys: ReadonlyArray<string>,
): void => {
	const baggage = Fiber.getCurrent()?.getRef(CurrentBaggage)
	if (baggage === undefined || baggage.size === 0) return
	Arr.forEach(keys, (key) => {
		const entry = baggage.get(key)
		if (entry !== undefined) attributes.set(key, entry.value)
	})
}
