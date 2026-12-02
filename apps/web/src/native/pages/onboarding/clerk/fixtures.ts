// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Clerk-mode `/sign-in` over a fake probe, for the lab: on a "preview" every access key is refused. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { LeaveForUrl } from "../workspace"
import { ClerkSignInPageNoDeps } from "./ClerkSignInPage"
import { CheckPreviewSignIn, ClerkSignInMessage, RequestPreviewTicket } from "./messages"

export const clerkSignInFixturePage = (isPreview: boolean) =>
	ClerkSignInPageNoDeps.pipe(
		Component.provide([
			CheckPreviewSignIn.toLayer(() =>
				Effect.succeed(ClerkSignInMessage.CheckedPreviewSignIn({ isEnabled: isPreview })),
			),
			RequestPreviewTicket.toLayer(() =>
				Effect.succeed(
					ClerkSignInMessage.FailedRequestPreviewTicket({ message: "Invalid preview access key" }),
				),
			),
			LeaveForUrl.toLayer(() => Effect.void),
		]),
	)
