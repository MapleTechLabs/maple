import { makeOnboardingTeamActions } from "./team-actions"
import { Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { Command } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { trackProduct } from "../../data/analytics"
import { clerkTeamOrganization, clerkTry } from "../../platform/clerk"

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

export const LoadTeam = Command.define("LoadOnboardingTeam", {
	messages: [TeamMessage.LoadedTeam],
	execute: loadTeam,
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

export const RunTeamOperation = Command.define("RunOnboardingTeamOperation", {
	args: { operation: Operation, value: Schema.String },
	messages: [TeamMessage.SucceededTeamOperation, TeamMessage.FailedTeamOperation],
	execute: ({ operation, value }) => runTeamOperation(operation, value),
})

/** A sent invitation is the `member_invited` product event; onboarding invites members only. */
const TrackMemberInvited = Command.define("TrackOnboardingMemberInvited", {
	messages: [TeamMessage.TrackedMemberInvited],
	execute: trackProduct("member_invited", { role: "org:member" }).pipe(
		Effect.as(TeamMessage.TrackedMemberInvited()),
	),
})

export const isNameDirty = (team: Team): boolean => Str.trim(team.name) !== team.savedName

export const isAlreadyInvited = (team: Team): boolean =>
	Arr.some(team.invited, (address) => Str.toLowerCase(address) === Str.toLowerCase(Str.trim(team.email)))

type TeamStep = Readonly<{ team: Team; commands: ReadonlyArray<Command.Command<TeamMessage>> }>

/** One operation at a time: a second submit while one is pending is dropped. */
const run = (team: Team, operation: "rename" | "invite", value: string): TeamStep => ({
	team: { ...team, pending: operation, feedback: null },
	commands: [RunTeamOperation({ operation, value })],
})

export const updateTeam = (team: Team, message: TeamMessage): TeamStep =>
	TeamMessage.match<TeamStep>(message, {
		LoadedTeam: ({ name, canManage, invitations }) => ({
			team: ready(name, invitations, canManage, canManage ? null : ADMIN_ONLY),
			commands: [],
		}),
		ChangedWorkspaceName: ({ value }) => ({ team: { ...team, name: value }, commands: [] }),
		ChangedTeammateEmail: ({ value }) => ({ team: { ...team, email: value }, commands: [] }),
		SubmittedRename: () =>
			!team.canManage || team.pending !== null || Str.trim(team.name) === "" || !isNameDirty(team)
				? { team, commands: [] }
				: run(team, "rename", Str.trim(team.name)),
		SubmittedInvite: () =>
			!team.canManage || team.pending !== null || Str.trim(team.email) === "" || isAlreadyInvited(team)
				? { team, commands: [] }
				: run(team, "invite", Str.trim(team.email)),
		SucceededTeamOperation: ({ operation, value }) => ({
			team:
				operation === "rename"
					? {
							...team,
							pending: null,
							name: value,
							savedName: value,
							feedback: {
								message: "Workspace name saved. Make yourself at home.",
								isError: false,
							},
						}
					: {
							...team,
							pending: null,
							email: "",
							invited: [...team.invited, value],
							feedback: { message: `Invitation sent to ${value}.`, isError: false },
						},
			commands: operation === "invite" ? [TrackMemberInvited()] : [],
		}),
		FailedTeamOperation: ({ message: failure }) => ({
			team: { ...team, pending: null, feedback: { message: failure, isError: true } },
			commands: [],
		}),
		TrackedMemberInvited: () => ({ team, commands: [] }),
	})
