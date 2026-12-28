/** The General tab's writes: Clerk for the name, logo and membership, the API for deletion. */
import { Command } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { clerkTry, currentClerkOrganization, currentClerkUser, switchAwayFrom } from "../../../platform/clerk"
import { clickFileInput } from "../../../kit/ImageDropzone"
import { ClerkOrganizationTag } from "../../../queries/settings-general"
import { GeneralTabMessage, LOGO_INPUT_ID } from "./model"

const messageOf = (error: { readonly message: string }) => error.message

export class RetryOrganization extends Command.Service<RetryOrganization>()("general/RetryOrganization", {
	invalidates: () => [ClerkOrganizationTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RenameOrganization extends Command.Service<RenameOrganization>()("general/RenameOrganization", {
	args: { submitted: Schema.String, sent: Schema.String },
	success: GeneralTabMessage,
	invalidates: () => [ClerkOrganizationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ submitted, sent }) =>
			currentClerkOrganization.pipe(
				Effect.flatMap((organization) =>
					clerkTry("Couldn't rename organization", () => organization.update({ name: sent })),
				),
				Effect.match({
					onSuccess: () => GeneralTabMessage.SucceededSaveName({ submitted, sent }),
					onFailure: (error) => GeneralTabMessage.FailedSaveName({ error: messageOf(error) }),
				}),
			),
		),
	)
}

/** Opens the hidden logo input's picker. */
export class PickLogo extends Command.Service<PickLogo>()("general/PickLogo", {}) {
	static readonly layer = this.toLayer(Effect.succeed(() => clickFileInput(LOGO_INPUT_ID)))
}

export class SetLogo extends Command.Service<SetLogo>()("general/SetLogo", {
	args: { file: Schema.NullOr(Schema.instanceOf(File)) },
	success: GeneralTabMessage,
	invalidates: () => [ClerkOrganizationTag],
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ file }) =>
			currentClerkOrganization.pipe(
				Effect.flatMap((organization) =>
					clerkTry(file === null ? "Couldn't remove logo" : "Couldn't update logo", () =>
						organization.setLogo({ file }),
					),
				),
				Effect.match({
					onSuccess: () => GeneralTabMessage.SucceededSetLogo({ isRemoved: file === null }),
					onFailure: (error) => GeneralTabMessage.FailedSetLogo({ error: messageOf(error) }),
				}),
			),
		),
	)
}

export class LeaveOrganization extends Command.Service<LeaveOrganization>()("general/LeaveOrganization", {
	args: { orgId: Schema.String },
	success: GeneralTabMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ orgId }) =>
			currentClerkUser.pipe(
				Effect.flatMap((user) =>
					clerkTry("Couldn't leave organization", () => user.leaveOrganization(orgId)),
				),
				Effect.match({
					onSuccess: () => GeneralTabMessage.SucceededLeave(),
					onFailure: (error) => GeneralTabMessage.FailedLeave({ error: messageOf(error) }),
				}),
			),
		),
	)
}

export class DeleteOrganization extends Command.Service<DeleteOrganization>()("general/DeleteOrganization", {
	success: GeneralTabMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.organizations.delete().pipe(
					Effect.match({
						onSuccess: ({ incompleteTeardowns }) =>
							GeneralTabMessage.SucceededDelete({
								incompleteTeardowns: incompleteTeardowns ?? [],
							}),
						onFailure: (error) =>
							GeneralTabMessage.FailedDelete({ failure: toLoadFailure(error) }),
					}),
				),
		),
	)
}

/** Another organization (or none) becomes active, then home. */
export class SwitchAwayFromOrganization extends Command.Service<SwitchAwayFromOrganization>()(
	"general/SwitchAwayFromOrganization",
	{ args: { orgId: Schema.String }, success: GeneralTabMessage },
) {
	static readonly layer = this.toLayer(
		Effect.succeed(({ orgId }) =>
			switchAwayFrom(orgId).pipe(Effect.as(GeneralTabMessage.CompletedSwitchAway())),
		),
	)
}
