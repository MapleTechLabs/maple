// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit sign-in view draws (`__parity__/<state>.html`):
// the Foldkit view writes or matches it, and the Effect UI form must match the same file.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import * as FoldkitSignIn from "../../../page/sign-in"
import * as Foldkit from "../../../page/sign-in/sign-in"
import { SignInFailure, SignInMessage, SignInWithRootPassword, Submission } from "./messages"
import { SignInModel, SignInPageNoDeps } from "./SignInPage"
import { SignInForm } from "./view"

type Failure = "rejected" | "unreachable" | "unexpected"

/** One state, as each framework's Model spells it. */
interface State {
	readonly name: string
	readonly password: string
	readonly isFocused: boolean
	readonly isTouched: boolean
	readonly submission: "idle" | "submitting" | Failure
}

/** Every state the view branches on: empty, typed (focused, left), sending, and each failure. */
const STATES: ReadonlyArray<State> = [
	{ name: "idle", password: "", isFocused: false, isTouched: false, submission: "idle" },
	{ name: "typing", password: "hunter2", isFocused: true, isTouched: false, submission: "idle" },
	{ name: "typed", password: "hunter2", isFocused: false, isTouched: true, submission: "idle" },
	{ name: "submitting", password: "hunter2", isFocused: false, isTouched: true, submission: "submitting" },
	{ name: "rejected", password: "hunter2", isFocused: false, isTouched: true, submission: "rejected" },
	{
		name: "unreachable",
		password: "hunter2",
		isFocused: false,
		isTouched: true,
		submission: "unreachable",
	},
	{ name: "unexpected", password: "hunter2", isFocused: false, isTouched: true, submission: "unexpected" },
]

const REJECTION = "Invalid root password"

const foldkitModel = (state: State): FoldkitSignIn.Model => ({
	password: state.password,
	isPasswordFocused: state.isFocused,
	isPasswordTouched: state.isTouched,
	submission:
		state.submission === "idle"
			? Foldkit.Submission.NotSubmitted()
			: state.submission === "submitting"
				? Foldkit.Submission.Submitting()
				: Foldkit.Submission.Failed({
						failure:
							state.submission === "rejected"
								? Foldkit.SignInFailure.Rejected({ message: REJECTION })
								: state.submission === "unreachable"
									? Foldkit.SignInFailure.Unreachable()
									: Foldkit.SignInFailure.Unexpected(),
					}),
})

const nativeModel = (state: State): SignInModel => ({
	password: Redacted.make(state.password),
	isPasswordFocused: state.isFocused,
	isPasswordTouched: state.isTouched,
	submission:
		state.submission === "idle"
			? Submission.NotSubmitted()
			: state.submission === "submitting"
				? Submission.Submitting()
				: Submission.Failed({
						failure:
							state.submission === "rejected"
								? SignInFailure.Rejected({ message: REJECTION })
								: state.submission === "unreachable"
									? SignInFailure.Unreachable()
									: SignInFailure.Unexpected(),
					}),
})

const foldkit = (state: State) =>
	foldkitHtml<FoldkitSignIn.Message>((h) =>
		h.submodel({
			slotId: "sign-in",
			model: foldkitModel(state),
			view: FoldkitSignIn.view,
			toParentMessage: (message) => message,
		}),
	)

/** The form's view at the Model its props hold, with no behaviour: one render per state. */
const SignInProbe = Html.component({
	name: "SignInProbe",
	props: SignInModel,
	model: SignInModel,
	message: SignInMessage,
}).make({
	init: ($) => $.props,
	update: ($) => $.model,
	view: (h, model) => SignInForm(h, model),
})

const noLogin = SignInWithRootPassword.toLayer(() => Effect.never)

describe("sign-in parity", () => {
	it("the Foldkit view draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI form draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await componentHtml(SignInProbe, nativeModel(state), noLogin)).toMatchFileSnapshot(
					`__parity__/${state.name}.html`,
				),
			),
		)
	})

	it("the component enters idle", async () => {
		await expect(await componentHtml(SignInPageNoDeps, {}, noLogin)).toMatchFileSnapshot(
			"__parity__/idle.html",
		)
	})
})
