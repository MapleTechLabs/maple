// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The workspace card with its switcher, held to what the Foldkit onboarding container draws
// (`page/onboarding/view` `clerkWorkspace`): `__parity__/org-switcher-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/clerk-org-switcher"
import { ORGS } from "./org-switcher-fixtures"
import { CreateOrganization, OrgSwitcherMessage, SwitchOrganization } from "./org-switcher-messages"
import { OrgSwitcherModel } from "./org-switcher-view"
import { OrgSwitcherProps, OrgSwitcherView } from "./OrgSwitcher"

const ID = "onboarding-org-switcher"

interface State {
	readonly name: string
	readonly isCreateOpen: boolean
	readonly typed: string
	readonly isCreating: boolean
	readonly error: string | null
}

const STATES: ReadonlyArray<State> = [
	{ name: "closed", isCreateOpen: false, typed: "", isCreating: false, error: null },
	{ name: "create-open", isCreateOpen: true, typed: "", isCreating: false, error: null },
	{ name: "create-typed", isCreateOpen: true, typed: "Acme", isCreating: false, error: null },
	{ name: "create-pending", isCreateOpen: true, typed: "Acme", isCreating: true, error: null },
	{ name: "create-failed", isCreateOpen: true, typed: "Acme", isCreating: false, error: "Name taken" },
]

const PROPS: OrgSwitcherProps = { id: ID, memberships: ORGS, activeOrgId: ORGS[0].id, name: ORGS[0].name }

const nativeModel = (state: State): OrgSwitcherModel => ({
	isCreateOpen: state.isCreateOpen,
	name: state.typed,
	region: Foldkit.init(ID).region,
	isCreating: state.isCreating,
	errorMessage: state.error,
	namespaceQuery: "",
})

const Probe = Html.component({
	name: "OrgSwitcherProbe",
	props: Schema.Struct({ model: OrgSwitcherModel }),
	model: Schema.Struct({}),
	message: OrgSwitcherMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => OrgSwitcherView(h, PROPS, h.props.model),
})

const noRequests = Layer.mergeAll(
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
)

describe("org switcher parity", () => {
	it("the Effect UI switcher draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(
					await componentHtml(Probe, { model: nativeModel(state) }, noRequests),
				).toMatchFileSnapshot(`__parity__/org-switcher-${state.name}.html`),
			),
		)
	})
})
