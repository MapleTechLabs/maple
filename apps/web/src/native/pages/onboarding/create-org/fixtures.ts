// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/org-required` over fake requests, for the lab: nothing is created, joined or opened. */
import { Component } from "@effect/ui"
import { Effect } from "effect"
import { CreateOrgPageNoDeps } from "./CreateOrgPage"
import {
	AcceptUserInvitation,
	CreateFirstOrganization,
	CreateOrgMessage,
	LoadUserInvitations,
	OpenFirstOrganization,
	SignOutOfClerk,
} from "./messages"
import { INVITATION } from "./parity-states"

/** The invitation read finds none, one, or fails. */
export type FixtureInvitations = "none" | "invited" | "failed"

const invitationsOf = (invitations: FixtureInvitations) =>
	invitations === "failed"
		? CreateOrgMessage.FailedLoadInvitations({ message: "Session expired" })
		: CreateOrgMessage.LoadedInvitations({ invitations: invitations === "invited" ? [INVITATION] : [] })

/** A create is refused (`isRefused`) or stays pending; a join and an open stay pending. */
export const createOrgFixturePage = (invitations: FixtureInvitations, isRefused: boolean) =>
	CreateOrgPageNoDeps.pipe(
		Component.provide([
			LoadUserInvitations.toLayer(() => Effect.succeed(invitationsOf(invitations))),
			CreateFirstOrganization.toLayer(() =>
				isRefused
					? Effect.succeed(CreateOrgMessage.FailedCreate({ message: "Name is already taken" }))
					: Effect.never,
			),
			AcceptUserInvitation.toLayer(() => Effect.never),
			OpenFirstOrganization.toLayer(() => Effect.never),
			SignOutOfClerk.toLayer(() => Effect.never),
		]),
	)
