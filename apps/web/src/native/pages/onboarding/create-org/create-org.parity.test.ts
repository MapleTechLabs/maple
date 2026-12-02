// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/org-required` state's HTML is held to the baseline the Foldkit form draws inside the onboarding
// container (`__parity__/<state>.html`), with one region and with two.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type * as Foldkit from "../../../../page/onboarding/create-org"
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
import { EMAIL, STATES } from "./parity-states"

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
