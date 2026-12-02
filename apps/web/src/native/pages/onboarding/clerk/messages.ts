// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Clerk-mode `/sign-in`'s messages, and the preview probe and ticket that answer them. */
import { Command, UiSchema } from "@effect/ui"
import { PreviewSignInRequest } from "@maple/domain/http"
import { Duration, Effect, Schema } from "effect"
import { endpointMessage } from "../../../../page/onboarding/request"
import { MapleApiClient } from "../../../../platform/api-clients"

export const Preview = Schema.Literals(["Checking", "Disabled", "Enabled"])
export type Preview = typeof Preview.Type

export const ClerkSignInMessage = UiSchema.TaggedEnum({
	CheckedPreviewSignIn: { isEnabled: Schema.Boolean },
	UpdatedAccessKey: { value: Schema.String },
	FocusedAccessKey: {},
	BlurredAccessKey: {},
	SubmittedPreviewSignIn: {},
	SucceededRequestPreviewTicket: { ticket: Schema.String },
	FailedRequestPreviewTicket: { message: Schema.String },
})
export type ClerkSignInMessage = typeof ClerkSignInMessage.Type

/** True only on PR previews; any failure or a 3 s timeout is false. */
export class CheckPreviewSignIn extends Command.Service<CheckPreviewSignIn>()(
	"onboarding/CheckPreviewSignIn",
	{
		success: ClerkSignInMessage,
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return () =>
				client.authPublic.previewSignInStatus().pipe(
					Effect.map((status) =>
						ClerkSignInMessage.CheckedPreviewSignIn({ isEnabled: status.enabled === true }),
					),
					Effect.timeout(Duration.seconds(3)),
					Effect.orElseSucceed(() => ClerkSignInMessage.CheckedPreviewSignIn({ isEnabled: false })),
				)
		}),
	)
}

/** `POST /api/auth/preview/sign-in` with the access key. */
export class RequestPreviewTicket extends Command.Service<RequestPreviewTicket>()(
	"onboarding/RequestPreviewTicket",
	{ args: { key: Schema.String }, success: ClerkSignInMessage },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiClient
			return ({ key }) =>
				client.authPublic.previewSignIn({ payload: new PreviewSignInRequest({ key }) }).pipe(
					Effect.map((result) =>
						ClerkSignInMessage.SucceededRequestPreviewTicket({ ticket: result.ticket }),
					),
					Effect.catch((error) =>
						Effect.succeed(
							ClerkSignInMessage.FailedRequestPreviewTicket({
								message: endpointMessage(error, "Preview sign-in failed"),
							}),
						),
					),
				)
		}),
	)
}

/** `/sign-in` again with the ticket, which Clerk's card redeems on mount. */
export const ticketSignInUrl = (ticket: string, target: string | null): string => {
	const params = new URLSearchParams({ __clerk_ticket: ticket })
	if (target !== null) params.set("redirect_url", target)
	return `/sign-in?${params.toString()}`
}
