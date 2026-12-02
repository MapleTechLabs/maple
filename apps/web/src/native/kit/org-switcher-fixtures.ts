// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Sample Clerk orgs for the org switcher's tests and labs, and the switcher over fake requests. */
import { Component } from "@effect/ui"
import { OrgId } from "@maple/domain"
import { Effect } from "effect"
import type { ClerkOrganization } from "../../platform/clerk"
import { CreateOrganization, OrgSwitcherMessage, SwitchOrganization } from "./org-switcher-messages"
import { OrgSwitcherNoDeps } from "./OrgSwitcher"

export const orgOf = (id: string, name: string): ClerkOrganization => ({
	id: OrgId.make(id),
	name,
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		dataSources: false,
		llmEvals: false,
		profiling: false,
		securityAudit: false,
		securityPosture: false,
	},
})

export const ORGS = [orgOf("org_acme", "Acme Inc"), orgOf("org_globex", "Globex")] as const

/** A switch never lands (the lab stays put); a create fails with `createFailure`, or never answers. */
export const orgSwitcherFixture = (createFailure: string | null) =>
	OrgSwitcherNoDeps.pipe(
		Component.provide([
			SwitchOrganization.toLayer(() => Effect.never),
			CreateOrganization.toLayer(() =>
				createFailure === null
					? Effect.never
					: Effect.succeed(OrgSwitcherMessage.FailedCreateOrganization({ message: createFailure })),
			),
		]),
	)
