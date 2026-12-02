// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Clerk-mode `/sign-in` (each preview state), `/sign-up` and the session task cards, held to what the
// Foldkit onboarding container draws (`__parity__/<state>.html`).
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { accountLayout } from "../../../../layout/account-layout"
import * as Onboarding from "../../../../page/onboarding"
import { type ClerkComponent, clerkCard } from "../../../../page/onboarding/clerk-card"
import * as FoldkitView from "../../../../page/onboarding/clerk-sign-in-view"
import { LeaveForUrl } from "../workspace"
import { ClerkCardPage } from "./ClerkCard"
import { ClerkSignInModel, ClerkSignInPageNoDeps, ClerkSignInView } from "./ClerkSignInPage"
import { CheckPreviewSignIn, ClerkSignInMessage, RequestPreviewTicket } from "./messages"

const TARGET = "/traces"

const SIGN_IN_STATES: ReadonlyArray<readonly [string, ClerkSignInModel]> = [
	[
		"sign-in-checking",
		{
			preview: "Checking",
			accessKey: "",
			isKeyFocused: false,
			isKeyTouched: false,
			isSubmitting: false,
			errorMessage: null,
		},
	],
	[
		"sign-in",
		{
			preview: "Disabled",
			accessKey: "",
			isKeyFocused: false,
			isKeyTouched: false,
			isSubmitting: false,
			errorMessage: null,
		},
	],
	[
		"sign-in-preview",
		{
			preview: "Enabled",
			accessKey: "",
			isKeyFocused: false,
			isKeyTouched: false,
			isSubmitting: false,
			errorMessage: null,
		},
	],
	[
		"sign-in-preview-typing",
		{
			preview: "Enabled",
			accessKey: "key",
			isKeyFocused: true,
			isKeyTouched: false,
			isSubmitting: false,
			errorMessage: null,
		},
	],
	[
		"sign-in-preview-submitting",
		{
			preview: "Enabled",
			accessKey: "key",
			isKeyFocused: false,
			isKeyTouched: true,
			isSubmitting: true,
			errorMessage: null,
		},
	],
	[
		"sign-in-preview-failed",
		{
			preview: "Enabled",
			accessKey: "key",
			isKeyFocused: false,
			isKeyTouched: true,
			isSubmitting: false,
			errorMessage: "Invalid preview access key",
		},
	],
]

const CARDS: ReadonlyArray<readonly [string, ClerkComponent]> = [
	["sign-up", "SignUp"],
	["task-reset-password", "TaskResetPassword"],
	["task-setup-mfa", "TaskSetupMFA"],
]

const foldkitSignIn = (model: ClerkSignInModel) =>
	foldkitHtml<Onboarding.Message>((h) =>
		FoldkitView.view(h, { _tag: "ClerkSignIn", target: TARGET, ...model }, Onboarding.toClerkSignIn),
	)

const foldkitCard = (component: ClerkComponent) =>
	foldkitHtml<Onboarding.Message>((h) => accountLayout(h, [clerkCard(h, component, TARGET)]))

const SignInProbe = Html.component({
	name: "ClerkSignInProbe",
	props: Schema.Struct({ model: ClerkSignInModel }),
	model: Schema.Struct({}),
	message: ClerkSignInMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => ClerkSignInView(h, h.props.model, TARGET),
})

const noRequests = Layer.mergeAll(
	CheckPreviewSignIn.toLayer(() => Effect.never),
	RequestPreviewTicket.toLayer(() => Effect.never),
	LeaveForUrl.toLayer(() => Effect.void),
)

describe("Clerk screens parity", () => {
	it("the Foldkit views draw each state's baseline", async () => {
		await Promise.all([
			...Arr.map(SIGN_IN_STATES, async ([name, model]) =>
				expect(await foldkitSignIn(model)).toMatchFileSnapshot(`__parity__/${name}.html`),
			),
			...Arr.map(CARDS, async ([name, component]) =>
				expect(await foldkitCard(component)).toMatchFileSnapshot(`__parity__/${name}.html`),
			),
		])
	})

	it("the Effect UI screens draw each state's baseline", async () => {
		await Promise.all([
			...Arr.map(SIGN_IN_STATES, async ([name, model]) =>
				expect(await componentHtml(SignInProbe, { model }, noRequests)).toMatchFileSnapshot(
					`__parity__/${name}.html`,
				),
			),
			...Arr.map(CARDS, async ([name, component]) =>
				expect(
					await componentHtml(ClerkCardPage, { component, target: TARGET }, Layer.empty),
				).toMatchFileSnapshot(`__parity__/${name}.html`),
			),
		])
	})

	it("the sign-in screen enters with nothing drawn while the preview probe runs", async () => {
		await expect(
			await componentHtml(ClerkSignInPageNoDeps, { target: TARGET }, noRequests),
		).toMatchFileSnapshot("__parity__/sign-in-checking.html")
	})
})
