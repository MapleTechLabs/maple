// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The workspace card with its switcher, held to what the Foldkit onboarding container draws
// (`page/onboarding/view` `clerkWorkspace`): `__parity__/org-switcher-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { button } from "@maple/views/ui/button"
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { workspaceCard } from "../../page/onboarding/workspace"
import * as Foldkit from "../../shell/clerk-org-switcher"
import * as FoldkitView from "../../shell/clerk-org-switcher-view"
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

const foldkitModel = (state: State): Foldkit.Model => {
	const base = Foldkit.init(ID)
	return {
		...base,
		// Settled open (`defaultOpen`): the native dialog draws no entry frame in a static render.
		createDialog: state.isCreateOpen
			? Dialog.init(`${ID}-create`, "dialog", { isOpen: true })
			: base.createDialog,
		name: state.typed,
		isCreating: state.isCreating,
		namespaceQuery: "",
		errorMessage: state.error,
	}
}

const foldkit = (state: State) =>
	foldkitHtml<Foldkit.Message>((h) =>
		h.submodel({
			slotId: ID,
			model: foldkitModel(state),
			view: FoldkitView.view,
			viewInputs: {
				memberships: ORGS,
				activeOrgId: Option.some(ORGS[0].id),
				align: "end",
				toView: ({ trigger, withTrigger }) =>
					workspaceCard(
						h,
						ORGS[0].name,
						withTrigger(
							button(h, { variant: "outline", size: "sm", attributes: trigger }, ["Switch"]),
						),
					),
			},
			toParentMessage: (message) => message,
		}),
	)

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
	it("the Foldkit switcher draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(
					`__parity__/org-switcher-${state.name}.html`,
				),
			),
		)
	})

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
