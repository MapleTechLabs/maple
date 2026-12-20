import { Effect } from "effect"

export const charge = Effect.fn("Payment.charge")(function* (
	orderId: string,
	provider: string,
	apiKey: string,
) {
	yield* Effect.annotateCurrentSpan("test.case", provider)
	yield* Effect.sleep("5 millis")
	if (provider === "offline") return yield* Effect.fail("payment offline")
	if (provider === "cancel") return yield* Effect.never
	return [orderId, apiKey]
})

export const quote = Effect.fn("Pricing.quote")((plan: string) => Effect.succeed(plan))
export const skip = Effect.fn("Denied.skip")(function* (provider: string) {
	return provider
})
