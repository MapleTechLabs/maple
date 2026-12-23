import { assert, describe, it } from "@effect/vitest"
import {
	AiCredits,
	aiCreditsFrom,
	AiCreditsExhausted,
	AiCreditsUnavailable,
	type AiCreditsApi,
} from "@maple/backend-core/billing/AiCredits"
import { OrgId } from "@maple/primitives"
import { Effect, Option, Schema } from "effect"
import { creditRefusalError, turnCreditRefusal } from "./turn-credits"

const ORG = Schema.decodeSync(OrgId)("org_customer")
const CAP = new AiCreditsExhausted({
	message: "This organization has reached its AI spending cap.",
	reason: "cap_reached",
	resetsAt: Date.UTC(2026, 11, 1),
})

const refusalWith = (available: AiCreditsApi["available"], ownKey = false) =>
	turnCreditRefusal(ORG, ownKey).pipe(Effect.provideService(AiCredits, aiCreditsFrom(available)))

it.effect("turnCreditRefusal", () =>
	Effect.gen(function* () {
		{
			// runs the turn when billing cannot be reached
			const refusal = yield* refusalWith(() =>
				Effect.fail(new AiCreditsUnavailable({ message: "Transport error" })),
			)
			assert.isTrue(Option.isNone(refusal))
		}
		{
			// tells the gate when the turn runs on the org's own key
			const refusal = yield* refusalWith(
				(_orgId, options) => (options?.ownKey === true ? Effect.succeedNone : Effect.fail(CAP)),
				true,
			)
			assert.isTrue(Option.isNone(refusal))
		}
	}),
)

describe("creditRefusalError", () => {
	it("leads with a readable code, then the message the org sees", () => {
		assert.strictEqual(
			creditRefusalError(CAP),
			"ai_credits_cap_reached: This organization has reached its AI spending cap.",
		)
	})
})
