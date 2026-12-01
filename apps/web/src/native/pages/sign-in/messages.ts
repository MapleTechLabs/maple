// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The self-hosted sign-in form's messages, and the login that answers with them. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Redacted, Schema } from "effect"
import { MapleAuthApi } from "../../../platform/auth-api"

/** Why the root password was not accepted; the view turns it into copy. */
export const SignInFailure = UiSchema.TaggedEnum({
	Rejected: { message: Schema.String },
	Unreachable: {},
	Unexpected: {},
})
export type SignInFailure = typeof SignInFailure.Type

export const Submission = UiSchema.TaggedEnum({
	NotSubmitted: {},
	Submitting: {},
	Failed: { failure: SignInFailure },
})
export type Submission = typeof Submission.Type

/** The password stays `Redacted` in the Model, messages and Command args, so the message log hides it. */
const Secret = Schema.Redacted(Schema.String)

export const SignInMessage = UiSchema.TaggedEnum({
	UpdatedPassword: { value: Secret },
	FocusedPassword: {},
	BlurredPassword: {},
	SubmittedSignIn: {},
	SucceededSignInWithRootPassword: { token: Secret },
	FailedSignInWithRootPassword: { failure: SignInFailure },
})
export type SignInMessage = typeof SignInMessage.Type

/** What the form tells its owner: a session token to save before leaving `/sign-in`. */
export const SignInEvents = UiSchema.TaggedEnum({ SignedIn: { token: Secret } })
export type SignInEvents = typeof SignInEvents.Type

const failed = (failure: SignInFailure) => SignInMessage.FailedSignInWithRootPassword({ failure })

const rejected = (error: { readonly message: string }) =>
	Effect.succeed(failed(SignInFailure.Rejected({ message: error.message })))

/** `POST /api/auth/login` with the root password. */
export class SignInWithRootPassword extends Command.Service<SignInWithRootPassword>()(
	"sign-in/SignInWithRootPassword",
	{ args: { password: Secret }, success: SignInMessage },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const auth = yield* MapleAuthApi
			return ({ password }) =>
				auth.login(Redacted.value(password)).pipe(
					Effect.map((session) =>
						SignInMessage.SucceededSignInWithRootPassword({
							token: Redacted.make(session.token),
						}),
					),
					Effect.catchTags({
						"@maple/http/errors/SelfHostedInvalidPasswordError": rejected,
						"@maple/http/errors/SelfHostedAuthDisabledError": rejected,
						"@maple/http/errors/SelfHostedLoginRateLimitError": rejected,
						HttpClientError: (error) =>
							Effect.succeed(
								failed(
									error.reason._tag === "TransportError"
										? SignInFailure.Unreachable()
										: SignInFailure.Unexpected(),
								),
							),
					}),
					Effect.orElseSucceed(() => failed(SignInFailure.Unexpected())),
				)
		}),
	)
}
