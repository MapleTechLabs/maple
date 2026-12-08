import { makeOnboardingTeamActions } from "./team-actions"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { clerkTeamOrganization, clerkTry } from "../../../platform/clerk"

// The team step: rename the workspace and invite teammates through the Clerk organization, or the self-hosted notice.

const Operation = Schema.Literals(["rename", "invite"])

export const Team = Schema.Struct({
	/** False until the workspace and its invitations are read ("Loading your workspace…"). */
	isLoaded: Schema.Boolean,
	name: Schema.String,
	savedName: Schema.String,
	email: Schema.String,
	invited: Schema.Array(Schema.String),
	feedback: Schema.NullOr(Schema.Struct({ message: Schema.String, isError: Schema.Boolean })),
	pending: Schema.NullOr(Operation),
	canManage: Schema.Boolean,
	unavailableReason: Schema.NullOr(Schema.String),
})

export type Team = typeof Team.Type

export const ready = (
	name: string,
	invited: ReadonlyArray<string>,
	canManage: boolean,
	reason: string | null,
): Team => ({
	isLoaded: true,
	name,
	savedName: name,
	email: "",
	invited,
	feedback: null,
	pending: null,
	canManage,
	unavailableReason: reason,
})

export const selfHostedTeam = (): Team =>
	ready("My workspace", [], false, "Team invitations are managed by your hosting administrator.")

export const loadingTeam = (): Team => ({ ...selfHostedTeam(), isLoaded: false, unavailableReason: null })

export const ADMIN_ONLY =
	"An organization admin can rename this workspace and invite teammates. You can continue with setup."

export const TeamMessage = defineMessageUnion({
	LoadedTeam: { name: Schema.String, canManage: Schema.Boolean, invitations: Schema.Array(Schema.String) },
	ChangedWorkspaceName: { value: Schema.String },
	ChangedTeammateEmail: { value: Schema.String },
	SubmittedRename: {},
	SubmittedInvite: {},
	SucceededTeamOperation: { operation: Operation, value: Schema.String },
	FailedTeamOperation: { message: Schema.String },
	/** `trackProduct("member_invited")` was handed to the session SDK. */
	TrackedMemberInvited: {},
})

export type TeamMessage = typeof TeamMessage.Type

/** The org's name and, for an admin, its pending invitations. */
export const loadTeam = Effect.gen(function* () {
	const maybeOrganization = yield* clerkTeamOrganization
	if (Option.isNone(maybeOrganization))
		return TeamMessage.LoadedTeam({ name: "My workspace", canManage: false, invitations: [] })
	const organization = maybeOrganization.value
	const invitations = organization.canManageMembers
		? yield* clerkTry("Couldn't load invitations", organization.pendingInvitations).pipe(
				Effect.orElseSucceed(() => []),
			)
		: []
	return TeamMessage.LoadedTeam({
		name: organization.name,
		canManage: organization.canManageMembers,
		invitations,
	})
})

/** `actions.rename` / `actions.invite` (`makeOnboardingTeamActions`) on the active organization. */
export const runTeamOperation = (operation: "rename" | "invite", value: string) =>
	Effect.gen(function* () {
		const maybeOrganization = yield* clerkTeamOrganization
		if (Option.isNone(maybeOrganization))
			return TeamMessage.FailedTeamOperation({
				message:
					operation === "rename"
						? "Couldn't rename the organization"
						: "Couldn't send the invitation",
			})
		const actions = makeOnboardingTeamActions(maybeOrganization.value)
		yield* operation === "rename" ? actions.rename(value) : actions.invite(value)
		return TeamMessage.SucceededTeamOperation({ operation, value })
	}).pipe(
		Effect.catchTag("@maple/web/OnboardingTeamError", (error) =>
			Effect.succeed(TeamMessage.FailedTeamOperation({ message: error.message })),
		),
	)

export const isAlreadyInvited = (team: Team): boolean =>
	Arr.some(team.invited, (address) => Str.toLowerCase(address) === Str.toLowerCase(Str.trim(team.email)))
