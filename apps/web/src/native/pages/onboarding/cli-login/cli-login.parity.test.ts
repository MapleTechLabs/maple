// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit CLI login view draws inside the onboarding
// container (`__parity__/<state>.html`), with each kind of workspace card.
import { Html } from "@effect/ui/html"
import * as OtpField from "@maple/views/kit/OtpField"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import * as Foldkit from "../../../../page/onboarding/cli-login"
import * as FoldkitView from "../../../../page/onboarding/cli-login-view"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { foldkitWorkspace, nativeWorkspace, type WorkspaceKind } from "../parity-workspace"
import { DecideCliDevice, InspectCliDevice, CliLoginMessage, CliLoginState } from "./messages"
import { CliLoginPageNoDeps } from "./CliLoginPage"
import { CliLoginModel, CliLoginView } from "./view"

type Step = "entry" | "failed" | "loading" | "ready" | "approved" | "denied" | "other-region"

interface State {
	readonly name: string
	readonly step: Step
	readonly code: string
	readonly workspace: WorkspaceKind
}

const STATES: ReadonlyArray<State> = [
	{ name: "entry", step: "entry", code: "", workspace: "self-hosted" },
	{ name: "entry-partial", step: "entry", code: "ABCD", workspace: "self-hosted" },
	{ name: "failed", step: "failed", code: "ABCD1234", workspace: "self-hosted" },
	{ name: "loading", step: "loading", code: "ABCD1234", workspace: "self-hosted" },
	{ name: "ready-self-hosted", step: "ready", code: "ABCD1234", workspace: "self-hosted" },
	{ name: "ready-clerk", step: "ready", code: "ABCD1234", workspace: "clerk" },
	{ name: "approved", step: "approved", code: "ABCD1234", workspace: "self-hosted" },
	{ name: "denied", step: "denied", code: "ABCD1234", workspace: "self-hosted" },
	{ name: "other-region", step: "other-region", code: "ABCD1234", workspace: "self-hosted" },
]

const FAILURE = "This CLI login code is invalid or expired."
const INFO = { userCode: "ABCD-1234", deviceName: "makisuo-mbp", expiresAtLabel: "12:10:00 PM" }

const otpOf = (code: string) =>
	OtpField.init({
		id: Foldkit.CODE_FIELD_ID,
		length: 8,
		value: code,
		validation: "alphanumeric",
		isUppercase: true,
	})

/** One step, built by whichever union `T` the framework spells it with. */
const stateOf = <T>(
	step: Step,
	make: Readonly<{
		Entry: () => T
		Failed: (args: { message: string }) => T
		Loading: () => T
		Ready: (args: { info: typeof INFO }) => T
		Approved: () => T
		Denied: () => T
		OtherRegion: (args: { region: "us" | "eu" }) => T
	}>,
): T => {
	switch (step) {
		case "entry":
			return make.Entry()
		case "failed":
			return make.Failed({ message: FAILURE })
		case "loading":
			return make.Loading()
		case "ready":
			return make.Ready({ info: INFO })
		case "approved":
			return make.Approved()
		case "denied":
			return make.Denied()
		case "other-region":
			return make.OtherRegion({ region: "eu" })
	}
}

const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "cli-login",
			model: {
				_tag: "CliLogin",
				state: stateOf<Foldkit.State>(state.step, Foldkit.State),
				otp: otpOf(state.code),
				pendingCode: null,
			},
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>((model, inner) =>
				FoldkitView.view(inner, model, foldkitWorkspace(h, state.workspace)),
			),
			toParentMessage: Onboarding.toCliLogin,
		}),
	)

const nativeModel = (state: State): CliLoginModel => ({
	state: stateOf<CliLoginState>(state.step, CliLoginState),
	otp: otpOf(state.code),
	pendingCode: null,
})

const Probe = Html.component({
	name: "CliLoginProbe",
	props: Schema.Struct({ model: CliLoginModel, kind: Schema.Literals(["self-hosted", "clerk"]) }),
	model: Schema.Struct({}),
	message: CliLoginMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => CliLoginView(h, h.props.model, nativeWorkspace(h.props.kind)),
})

const noRequests = Layer.mergeAll(
	InspectCliDevice.toLayer(() => Effect.never),
	DecideCliDevice.toLayer(() => Effect.never),
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
)

describe("CLI login parity", () => {
	it("the Foldkit view draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI screen draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(
					await componentHtml(
						Probe,
						{ model: nativeModel(state), kind: state.workspace },
						noRequests,
					),
				).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the component enters the form, loading on a full code, or the other-region notice", async () => {
		const workspace = nativeWorkspace("self-hosted")
		await expect(await componentHtml(CliLoginPageNoDeps, { workspace }, noRequests)).toMatchFileSnapshot(
			"__parity__/entry.html",
		)
		await expect(
			await componentHtml(
				CliLoginPageNoDeps,
				{ workspace, userCode: "abcd-1234", here: "us" },
				noRequests,
			),
		).toMatchFileSnapshot("__parity__/loading.html")
		await expect(
			await componentHtml(
				CliLoginPageNoDeps,
				{ workspace, userCode: "ABCD1234", region: "eu", here: "us" },
				noRequests,
			),
		).toMatchFileSnapshot("__parity__/other-region.html")
	})
})
