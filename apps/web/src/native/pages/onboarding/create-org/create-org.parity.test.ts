// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/org-required` state's HTML is held to the baseline the Foldkit form draws inside the onboarding
// container (`__parity__/<state>.html`), with one region and with two.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { Submodel } from "foldkit"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import type * as Foldkit from "../../../../page/onboarding/create-org"
import * as FoldkitView from "../../../../page/onboarding/create-org-view"
import { ClerkOrganization } from "../../../../platform/clerk"
import { CreateOrgPageNoDeps, CreateOrgView } from "./CreateOrgPage"
import {
	AcceptUserInvitation,
	CreateFirstOrganization,
	CreateOrgMessage,
	CreateOrgModel,
	LoadUserInvitations,
	OpenFirstOrganization,
	SignOutOfClerk,
} from "./messages"
import { EMAIL, type State, STATES } from "./parity-states"

const foldkit = (state: State) =>
	foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding:OrgRequired",
			model: state.model,
			view: Submodel.defineView<Foldkit.Model, Foldkit.Message>((model, inner) =>
				FoldkitView.view(inner, model, state.email, state.memberships, state.showRegions),
			),
			toParentMessage: Onboarding.toCreateOrg,
		}),
	)

/** The Foldkit Model less its screen tag: the same fields, the same phases. */
const nativeModel = ({ _tag, ...model }: Foldkit.Model): CreateOrgModel => model

const ProbeProps = Schema.Struct({
	model: CreateOrgModel,
	email: Schema.NullOr(Schema.String),
	memberships: Schema.Array(ClerkOrganization),
	showRegions: Schema.Boolean,
})

const Probe = Html.component({
	name: "CreateOrgProbe",
	props: ProbeProps,
	model: Schema.Struct({}),
	message: CreateOrgMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => CreateOrgView(h, h.props.model, h.props.email, h.props.memberships, h.props.showRegions),
})

export const noRequests = Layer.mergeAll(
	LoadUserInvitations.toLayer(() => Effect.never),
	CreateFirstOrganization.toLayer(() => Effect.never),
	AcceptUserInvitation.toLayer(() => Effect.never),
	OpenFirstOrganization.toLayer(() => Effect.never),
	SignOutOfClerk.toLayer(() => Effect.never),
)

describe("org required parity", () => {
	it("the Foldkit form draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the Effect UI form draws each state's baseline", async () => {
		await Promise.all(
			Arr.map(STATES, async (state) =>
				expect(
					await componentHtml(
						Probe,
						{
							model: nativeModel(state.model),
							email: state.email,
							memberships: state.memberships,
							showRegions: state.showRegions,
						},
						noRequests,
					),
				).toMatchFileSnapshot(`__parity__/${state.name}.html`),
			),
		)
	})

	it("the component enters with the guessed name, reading the invitations", async () => {
		await expect(
			await componentHtml(
				CreateOrgPageNoDeps,
				{ email: EMAIL, fullName: "David Smith", memberships: [], showRegions: false },
				noRequests,
			),
		).toMatchFileSnapshot("__parity__/loading-invitations.html")
	})
})
