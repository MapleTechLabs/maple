// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit sign-in view draws (`__parity__/<state>.html`).
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as FoldkitSignIn from "../../../page/sign-in"
import { SignInFailure, Submission } from "../../../page/sign-in/sign-in"

type FoldkitModel = FoldkitSignIn.Model

const typed = (fields: Partial<FoldkitModel>): FoldkitModel => ({
	...FoldkitSignIn.init(),
	password: "hunter2",
	...fields,
})

/** Every state the view branches on: empty, typed (focused, left), sending, and each failure. */
const STATES: ReadonlyArray<readonly [string, FoldkitModel]> = [
	["idle", FoldkitSignIn.init()],
	["typing", typed({ isPasswordFocused: true })],
	["typed", typed({ isPasswordTouched: true })],
	["submitting", typed({ isPasswordTouched: true, submission: Submission.Submitting() })],
	[
		"rejected",
		typed({
			isPasswordTouched: true,
			submission: Submission.Failed({
				failure: SignInFailure.Rejected({ message: "Invalid root password" }),
			}),
		}),
	],
	[
		"unreachable",
		typed({
			isPasswordTouched: true,
			submission: Submission.Failed({ failure: SignInFailure.Unreachable() }),
		}),
	],
	[
		"unexpected",
		typed({
			isPasswordTouched: true,
			submission: Submission.Failed({ failure: SignInFailure.Unexpected() }),
		}),
	],
]

const foldkit = (model: FoldkitModel) =>
	foldkitHtml<FoldkitSignIn.Message>((h) =>
		h.submodel({ slotId: "sign-in", model, view: FoldkitSignIn.view, toParentMessage: (message) => message }),
	)

describe("sign-in parity", () => {
	it("the Foldkit view draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async ([state, model]) =>
				expect(await foldkit(model)).toMatchFileSnapshot(`__parity__/${state}.html`),
			),
		)
	})
})
