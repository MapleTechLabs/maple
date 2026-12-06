/** `/org-required` parity states: each one as a Foldkit Model, for the baselines and the port's checks. */
import { OrgId } from "@maple/domain"
import type { MapleRegion } from "@maple/domain/organization-regions"
import { Option } from "effect"
import type { ClerkOrganization, UserInvitation } from "../../../../platform/clerk"
import * as Foldkit from "../../../model/onboarding/create-org"

export const EMAIL = "david@acme.dev"

export const MEMBER: ClerkOrganization = {
	id: OrgId.make("org_redirect"),
	name: "Redirect test US",
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		alertFlows: false,
		dataSources: false,
		deployments: false,
		llmEvals: false,
		profiling: false,
		securityAudit: false,
		securityPosture: false,
	},
}

export const INVITATION: UserInvitation = {
	id: "orginv_1",
	orgId: "org_heartbeat",
	orgName: "Heartbeat",
	imageUrl: "",
}

export const PICTURED: UserInvitation = {
	id: "orginv_2",
	orgId: "org_pictured",
	orgName: "Pictured Co",
	imageUrl: "https://img.clerk.com/pictured.png",
}

export const USER = Option.some({ fullName: "David Smith", email: EMAIL, imageUrl: "" })

export interface State {
	readonly name: string
	readonly model: Foldkit.Model
	readonly email: string | null
	readonly memberships: ReadonlyArray<ClerkOrganization>
	/** A deployment with more than one region: the region cards and the preview's flag show. */
	readonly showRegions: boolean
}

const base = (region: MapleRegion): Foldkit.Model => ({
	...Foldkit.initialModel(USER),
	region,
	invitations: [],
})

const state = (
	name: string,
	model: Partial<Foldkit.Model>,
	extra: Partial<Pick<State, "email" | "memberships">> = {},
	region: MapleRegion = "us",
	showRegions = false,
): State => ({
	showRegions,
	name,
	model: { ...base(region), ...model },
	email: extra.email === undefined ? EMAIL : extra.email,
	memberships: extra.memberships ?? [],
})

/** Every state the form branches on, with one region (no region field) and with two. */
export const STATES: ReadonlyArray<State> = [
	state("loading-invitations", { invitations: null }),
	state("idle", {}),
	state("idle-no-suggestion", { name: "", suggestedFrom: null }, { email: null }),
	state("typed", { name: "Acme Labs" }),
	state("invited", { invitations: [INVITATION, PICTURED] }),
	state("member", { invitations: [INVITATION] }, { memberships: [MEMBER] }),
	state("invitations-failed", { invitationsError: "Session expired" }),
	state("creating", { phase: Foldkit.Phase.Creating({ name: "Acme", region: "us" }) }),
	state("created-opening", {
		phase: Foldkit.Phase.Created({ orgId: "org_acme", name: "Acme", region: "us", isOpening: true }),
	}),
	state("created-failed", {
		phase: Foldkit.Phase.Created({ orgId: "org_acme", name: "Acme", region: "us", isOpening: false }),
		errorMessage: "Couldn't open that organization.",
	}),
	state("create-refused", { errorMessage: "Name is already taken" }),
	state("joining", { invitations: [INVITATION], phase: Foldkit.Phase.Joining({ id: "orginv_1" }) }),
	state(
		"opening",
		{ invitations: [INVITATION], phase: Foldkit.Phase.Opening({ id: "org_redirect" }) },
		{ memberships: [MEMBER] },
	),
	// A deployment with more than one region: the region cards show.
	state("regions-us", {}, {}, "us", true),
	state("regions-eu", {}, {}, "eu", true),
	state(
		"regions-created",
		{
			phase: Foldkit.Phase.Created({ orgId: "org_acme", name: "Acme", region: "eu", isOpening: false }),
			errorMessage: "Couldn't open that organization.",
		},
		{},
		"eu",
		true,
	),
]
