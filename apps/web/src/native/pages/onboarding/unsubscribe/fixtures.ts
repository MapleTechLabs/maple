// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The unsubscribe screen over a fake request, for the lab. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { UnsubscribeEmail, UnsubscribeMessage } from "./messages"
import { UnsubscribePageNoDeps } from "./UnsubscribePage"

/** How the fake request answers: never (the button stays loading), done, or a failure. */
export type FixtureUnsubscribe = "pending" | "accepted" | "invalid" | "failed"

const answerOf = (answer: FixtureUnsubscribe) => {
	switch (answer) {
		case "pending":
			return Effect.never
		case "accepted":
			return Effect.succeed(UnsubscribeMessage.SucceededUnsubscribe())
		case "invalid":
			return Effect.succeed(UnsubscribeMessage.FailedUnsubscribe({ isInvalidToken: true }))
		case "failed":
			return Effect.succeed(UnsubscribeMessage.FailedUnsubscribe({ isInvalidToken: false }))
	}
}

export const unsubscribeFixturePage = (answer: FixtureUnsubscribe) =>
	UnsubscribePageNoDeps.pipe(Component.provide([UnsubscribeEmail.toLayer(() => answerOf(answer))]))
