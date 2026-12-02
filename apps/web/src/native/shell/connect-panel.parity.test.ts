// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar's Connect popover, held to what the Foldkit shell draws (`shell/connect-panel-view`) for
// each state of its key and overview reads: `__parity__/connect-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitPopover from "@maple/views/ui/popover"
import { Array as Arr, Layer, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/connect-panel"
import * as FoldkitView from "../../shell/connect-panel-view"
import { CONNECT_STATES } from "./connect-panel-fixtures"
import { AgentPromptView } from "../pages/onboarding/quick-start/AgentHandoff"
import { initialAgent } from "../pages/onboarding/quick-start/agent-messages"
import { ConnectPopover } from "./ConnectPanel"
import { type ConnectBody, ConnectPanelContent } from "./connect-panel-view"

const foldkitModel = (body: ConnectBody | null): Foldkit.Model => {
	const popover = FoldkitPopover.init(Foldkit.POPOVER_ID, { align: "end", isOpen: body !== null })
	if (body === null) return { ...Foldkit.init(), popover }
	return {
		...Foldkit.init(),
		popover,
		orgId: "org_1",
		keys: body.keys,
		services: body.services,
		isOverviewFailed: body.isOverviewFailed,
		isPublicKeyVisible: body.isPublicKeyVisible,
		isPrivateKeyVisible: body.isPrivateKeyVisible,
	}
}

const foldkit = (body: ConnectBody | null) =>
	foldkitHtml<Foldkit.Message>((h) =>
		h.submodel({
			slotId: "shell-connect",
			model: foldkitModel(body),
			view: FoldkitView.view,
			toParentMessage: (message) => message,
		}),
	)

describe("connect panel parity", () => {
	Arr.forEach(CONNECT_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state.body)).toMatchFileSnapshot(
				`__parity__/connect-${state.name}.html`,
			)
		})
	})
})

/** The popover open on a given body, the agent prompt as its first render draws it. */
const Probe = Html.component({
	name: "ConnectPanelProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const body = Option.match(
			Arr.findFirst(CONNECT_STATES, (state) => state.name === h.props.state),
			{ onNone: () => null, onSome: (state) => state.body },
		)
		return ConnectPopover(
			h,
			{ open: body !== null, onOpenChange: (open) => (open ? "open" : "close") },
			body === null
				? h.text("")
				: ConnectPanelContent(
						h,
						body,
						{ revealPublicKey: "public", revealPrivateKey: "private" },
						AgentPromptView(h, {
							model: initialAgent,
							surface: "connect_panel",
							publicKey: body.keys._tag === "Ready" ? body.keys.publicKey : "",
							toMessage: () => "agent",
							showsProgress: false,
						}),
					),
		)
	},
})

describe("connect panel parity (Effect UI)", () => {
	Arr.forEach(CONNECT_STATES, (state) => {
		it(`${state.name}: the Effect UI panel holds it`, async () => {
			await expect(await componentHtml(Probe, { state: state.name }, Layer.empty)).toMatchFileSnapshot(
				`__parity__/connect-${state.name}.html`,
			)
		})
	})
})
