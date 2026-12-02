// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The role editor's writes, through the internal API; each change reads the role list again. */
import * as Policy from "@maple/domain/policy"
import { Command } from "@effect/ui"
import { failureMessage, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { RolesTag } from "../../../queries/settings-roles"
import { createRole, RoleDraft, updateRole } from "../roles/roles"
import { RoleEditorMessage as Msg } from "./model"

/** The drafts as one update, against the version the editor read. */
export class SaveRole extends Command.Service<SaveRole>()("role/SaveRole", {
	args: { roleId: Policy.CustomRoleId, payload: RoleDraft, expectedUpdatedAt: Schema.Number },
	success: Msg,
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ roleId, payload, expectedUpdatedAt }) =>
					updateRole(roleId, payload, expectedUpdatedAt).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: (role) => Msg.SucceededSave({ role }),
							onFailure: (error) =>
								Msg.FailedSave({ error: failureMessage(toLoadFailure(error)) }),
						}),
					),
		),
	)
}

/** A built-in role's copy, made from the duplicate dialog. */
export class DuplicateRole extends Command.Service<DuplicateRole>()("role/DuplicateRole", {
	args: RoleDraft.fields,
	success: Msg,
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => (draft) =>
				createRole(draft).pipe(
					Effect.provideService(MapleInternalApiClient, client),
					Effect.match({
						onSuccess: (role) => Msg.SucceededCreate({ key: role.id, name: role.name }),
						// A taken name or the role limit: said in the dialog, which stays open to fix it.
						onFailure: (error) =>
							Msg.FailedCreate({ error: failureMessage(toLoadFailure(error)) }),
					}),
				),
		),
	)
}

/** Try again on the list: it and the holders read again. */
export class RetryRole extends Command.Service<RetryRole>()("role/RetryRole", {
	invalidates: () => [RolesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
