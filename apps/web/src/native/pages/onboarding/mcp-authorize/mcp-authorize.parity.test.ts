// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit MCP consent view draws inside the onboarding
// container (`__parity__/<state>.html`), with each kind of workspace card.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { nativeWorkspace, type WorkspaceKind } from "../parity-workspace"
import { LeaveForUrl } from "../workspace"
import {
	DecideMcpAuthorization,
	InspectMcpAuthorization,
	McpAuthorizeMessage,
	McpAuthorizeState,
} from "./messages"
import { McpAuthorizeModel, McpAuthorizePageNoDeps, McpAuthorizeView } from "./McpAuthorizePage"

type Step = "loading" | "ready" | "redirecting" | "failed"

interface State {
	readonly name: string
	readonly step: Step
	readonly workspace: WorkspaceKind
	readonly returnsTo?: string
	readonly failure?: string
}

const STATES: ReadonlyArray<State> = [
	{ name: "loading", step: "loading", workspace: "self-hosted" },
	{ name: "failed", step: "failed", workspace: "self-hosted" },
	{
		name: "incomplete",
		step: "failed",
		workspace: "self-hosted",
		failure: "This authorization link is incomplete.",
	},
	{ name: "redirecting", step: "redirecting", workspace: "self-hosted" },
	{ name: "ready-self-hosted", step: "ready", workspace: "self-hosted" },
	{ name: "ready-clerk", step: "ready", workspace: "clerk" },
	{
		name: "ready-long-target",
		step: "ready",
		workspace: "self-hosted",
		returnsTo: "cursor:/oauth/callback/very-long-path-for-a-client",
	},
]

const FAILURE = "This authorization request has already been used."
const infoOf = (state: State) => ({
	clientName: "Claude",
	returnsTo: state.returnsTo ?? "claude.ai",
	expiresAtLabel: "12:10:00 PM",
})

const nativeModel = (state: State): McpAuthorizeModel => ({
	requestId: "mcpreq_1",
	state:
		state.step === "loading"
			? McpAuthorizeState.Loading()
			: state.step === "ready"
				? McpAuthorizeState.Ready({ info: infoOf(state) })
				: state.step === "redirecting"
					? McpAuthorizeState.Redirecting()
					: McpAuthorizeState.Failed({ message: state.failure ?? FAILURE }),
})

const ProbeProps = Schema.Struct({
	model: McpAuthorizeModel,
	kind: Schema.Literals(["self-hosted", "clerk"]),
})

const Probe = Html.component({
	name: "McpAuthorizeProbe",
	props: ProbeProps,
	model: Schema.Struct({}),
	message: McpAuthorizeMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => McpAuthorizeView(h, h.props.model, nativeWorkspace(h.props.kind)),
})

const noRequests = Layer.mergeAll(
	InspectMcpAuthorization.toLayer(() => Effect.never),
	DecideMcpAuthorization.toLayer(() => Effect.never),
	LeaveForUrl.toLayer(() => Effect.void),
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
)

describe("MCP authorize parity", () => {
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

	it("the component enters loading with a request id, and fails at once without one", async () => {
		const workspace = nativeWorkspace("self-hosted")
		await expect(
			await componentHtml(McpAuthorizePageNoDeps, { requestId: "mcpreq_1", workspace }, noRequests),
		).toMatchFileSnapshot("__parity__/loading.html")
		await expect(
			await componentHtml(McpAuthorizePageNoDeps, { workspace }, noRequests),
		).toMatchFileSnapshot("__parity__/incomplete.html")
	})
})
