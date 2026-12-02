// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit unsubscribe view draws (`__parity__/<state>.html`).
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../../../page/onboarding/unsubscribe"
import { UnsubscribeEmail, UnsubscribeMessage, UnsubscribeState } from "./messages"
import { UnsubscribeModel, UnsubscribePageNoDeps, UnsubscribeView } from "./UnsubscribePage"

interface State {
	readonly name: string
	readonly token: string | null
	readonly state: "idle" | "pending" | "done" | "failed"
}

const FAILURE = "Couldn't unsubscribe this address. Try again."

/** Every branch: no token, each token kind's copy, sending, failed and done. */
const STATES: ReadonlyArray<State> = [
	{ name: "missing-token", token: null, state: "idle" },
	{ name: "digest-idle", token: "digest.abc", state: "idle" },
	{ name: "web-analytics-idle", token: "web-analytics.abc", state: "idle" },
	{ name: "other-idle", token: "other.abc", state: "idle" },
	{ name: "pending", token: "digest.abc", state: "pending" },
	{ name: "failed", token: "digest.abc", state: "failed" },
	{ name: "done", token: "digest.abc", state: "done" },
]

const foldkitModel = (state: State): Foldkit.Model => ({
	_tag: "Unsubscribe",
	token: state.token,
	state:
		state.state === "idle"
			? Foldkit.State.Idle()
			: state.state === "pending"
				? Foldkit.State.Pending()
				: state.state === "done"
					? Foldkit.State.Done()
					: Foldkit.State.Failed({ message: FAILURE }),
})

const nativeModel = (state: State): UnsubscribeModel => ({
	token: state.token,
	state:
		state.state === "idle"
			? UnsubscribeState.Idle()
			: state.state === "pending"
				? UnsubscribeState.Pending()
				: state.state === "done"
					? UnsubscribeState.Done()
					: UnsubscribeState.Failed({ message: FAILURE }),
})

const foldkit = (state: State) => foldkitHtml<Foldkit.Message>((h) => Foldkit.view(h, foldkitModel(state)))

const UnsubscribeProbe = Html.component({
	name: "UnsubscribeProbe",
	props: UnsubscribeModel,
	model: UnsubscribeModel,
	message: UnsubscribeMessage,
}).make({
	init: ($) => $.props,
	update: ($) => $.model,
	view: (h, model) => UnsubscribeView(h, model),
})

const noRequest = UnsubscribeEmail.toLayer(() => Effect.never)

describe("unsubscribe parity", () => {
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
					await componentHtml(UnsubscribeProbe, nativeModel(state), noRequest),
				).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the component enters idle, or the incomplete-link card with no token", async () => {
		await expect(
			await componentHtml(UnsubscribePageNoDeps, { token: "digest.abc" }, noRequest),
		).toMatchFileSnapshot("__parity__/digest-idle.html")
		await expect(
			await componentHtml(UnsubscribePageNoDeps, { token: null }, noRequest),
		).toMatchFileSnapshot("__parity__/missing-token.html")
	})
})
