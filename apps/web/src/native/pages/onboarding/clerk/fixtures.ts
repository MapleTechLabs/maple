// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Clerk screens over fake requests, for the lab. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { LeaveForUrl } from "../workspace"
import { ClerkSignInPageNoDeps } from "./ClerkSignInPage"
import { WrongRegionPageNoDeps } from "./WrongRegionPage"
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

/** The wrong-region notice for the lab: a switch, a create and a leave all stay put. */
export const wrongRegionFixturePage = WrongRegionPageNoDeps.pipe(
	Component.provide([
		LeaveForUrl.toLayer(() => Effect.void),
		SwitchOrganization.toLayer(() => Effect.never),
		CreateOrganization.toLayer(() => Effect.never),
	]),
)
