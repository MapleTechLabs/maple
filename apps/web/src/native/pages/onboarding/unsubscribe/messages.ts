// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/unsubscribe`'s states and messages, and the request that answers with them. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { MapleApiClient } from "../../../../platform/api-clients"

export const UnsubscribeState = UiSchema.TaggedEnum({
	Idle: {},
	Pending: {},
	Done: {},
	Failed: { message: Schema.String },
})
export type UnsubscribeState = typeof UnsubscribeState.Type

export const UnsubscribeMessage = UiSchema.TaggedEnum({
	ClickedUnsubscribe: {},
	SucceededUnsubscribe: {},
	FailedUnsubscribe: { isInvalidToken: Schema.Boolean },
})
export type UnsubscribeMessage = typeof UnsubscribeMessage.Type

/** `POST /api/email/unsubscribe?token=`; a bad token reads differently from any other failure. */
export class UnsubscribeEmail extends Command.Service<UnsubscribeEmail>()("onboarding/UnsubscribeEmail", {
	args: { token: Schema.String },
	success: UnsubscribeMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ token }) =>
				client.emailPublic.unsubscribe({ query: { token } }).pipe(
					Effect.as(UnsubscribeMessage.SucceededUnsubscribe()),
					Effect.catch((error) =>
						Effect.succeed(
							UnsubscribeMessage.FailedUnsubscribe({
								isInvalidToken:
									error._tag === "@maple/http/errors/DigestUnsubscribeTokenInvalidError",
							}),
						),
					),
				)
		}),
	)
}
