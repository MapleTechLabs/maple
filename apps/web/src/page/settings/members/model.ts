import { RoleListResponse, RoleRef } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { orgRoleKeys } from "../../../native/pages/settings/members/org-membership"
import { RoleListData } from "../roles/model"
import { Schema } from "effect"
import { AsyncData } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as Menu from "@maple/views/ui/menu"
import * as Select from "@maple/views/ui/select"

// The Members tab: the active Clerk organization's memberships and pending invitations, read and
// written through clerk-js.

export const OrgRole = Schema.Literals(orgRoleKeys)
export type OrgRole = typeof OrgRole.Type

export const MemberRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	identifier: Schema.String,
	/** `publicUserData.imageUrl`, `""` without one. */
	imageUrl: Schema.String,
	/** The member's user id, which a role change addresses. */
	userId: Schema.String,
	role: Schema.String,
	/** On `org:custom`, the custom role the membership names; `null` on a built-in role. */
	customRoleId: Schema.NullOr(Schema.String),
	createdAtMs: Schema.Number,
	isCurrentUser: Schema.Boolean,
})
export type MemberRow = typeof MemberRow.Type

export const InvitationRow = Schema.Struct({
	id: Schema.String,
	email: Schema.String,
	role: Schema.String,
	createdAtMs: Schema.Number,
})
export type InvitationRow = typeof InvitationRow.Type

/** One page of a Clerk paginated list and the list's total. */
const PageOf = <S extends Schema.Top>(row: S) =>
	Schema.Struct({ rows: Schema.Array(row), total: Schema.Number })
export const MembersPage = PageOf(MemberRow)
export const InvitationsPage = PageOf(InvitationRow)

/** The pages loaded so far, flattened. */
const ListOf = <S extends Schema.Top>(row: S) =>
	Schema.Struct({
		rows: Schema.Array(row),
		total: Schema.Number,
		page: Schema.Number,
		isFetchingMore: Schema.Boolean,
	})
export const MembersData = AsyncData.Schema(ListOf(MemberRow), LoadFailure)
export const InvitationsData = AsyncData.Schema(ListOf(InvitationRow), LoadFailure)

/** `next` is the role's key (`admin`, or a custom role's id); `roleName` names it in the toast. */
const roleChangeFields = {
	memberId: Schema.String,
	userId: Schema.String,
	name: Schema.String,
	next: Schema.String,
	roleName: Schema.String,
	ref: RoleRef,
}

/**
 * A role change: on the inline confirm strip under the member's row (making someone an admin), then
 * while it saves; any other change saves at once (`Applying`), with no strip.
 */
export const PendingRoleChange = Schema.Union([
	Schema.TaggedStruct("Confirming", roleChangeFields),
	Schema.TaggedStruct("Saving", roleChangeFields),
	Schema.TaggedStruct("Applying", roleChangeFields),
])
export type PendingRoleChange = typeof PendingRoleChange.Type

export const Model = Schema.Struct({
	grants: Schema.Array(Policy.PermissionName),
	/** The org's first admin, named by the notice members see. */
	adminName: Schema.NullOr(Schema.String),
	hasOrganization: Schema.NullOr(Schema.Boolean),
	orgName: Schema.String,
	members: MembersData.schema,
	invitations: InvitationsData.schema,
	/** The built-in and custom roles, for the picker and to name a custom role's holders. */
	roles: RoleListData.schema,
	/** Bumped by each read from page 1: a page answer for an older one is dropped. */
	membersGeneration: Schema.Number,
	invitationsGeneration: Schema.Number,
	inviteDialog: Dialog.Model,
	inviteEmail: Field.Model,
	inviteRole: Select.Model,
	isInviting: Schema.Boolean,
	roleSelects: Schema.Record(Schema.String, Select.Model),
	pendingRole: Schema.NullOr(PendingRoleChange),
	rowMenus: Schema.Record(Schema.String, Menu.Model),
	removing: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
	removeDialog: Dialog.Model,
	isRemoving: Schema.Boolean,
	revoking: Schema.NullOr(InvitationRow),
	revokeDialog: Dialog.Model,
	isRevoking: Schema.Boolean,
	resending: Schema.Array(Schema.String),
})
export type Model = typeof Model.Type

/** The viewer may invite, remove and re-role members (`members:manage`). */
export const canManage = (model: Pick<Model, "grants">): boolean => Policy.can(model.grants, "members:manage")

const done = <A extends Schema.Top>(schema: A) => ({ result: Schema.Result(schema, Schema.String) })

export const Message = defineMessageUnion({
	CompletedFetchOrganization: { name: Schema.NullOr(Schema.String) },
	CompletedFetchAdminName: { name: Schema.NullOr(Schema.String) },
	CompletedFetchMembers: {
		page: Schema.Number,
		generation: Schema.Number,
		result: Schema.Result(MembersPage, LoadFailure),
	},
	CompletedFetchRoles: { result: Schema.Result(RoleListResponse, LoadFailure) },
	CompletedFetchInvitations: {
		page: Schema.Number,
		generation: Schema.Number,
		result: Schema.Result(InvitationsPage, LoadFailure),
	},
	ClickedLoadMoreMembers: {},
	ClickedLoadMoreInvitations: {},
	ClickedInvite: {},
	GotInviteDialogMessage: { message: Dialog.Message },
	GotInviteEmailMessage: { message: Field.Message },
	GotInviteRoleMessage: { message: Select.Message },
	SubmittedInvite: {},
	CompletedInvite: { email: Schema.String, role: OrgRole, ...done(Schema.Void) },
	/** `trackProduct("member_invited")` was handed to the session SDK. */
	CompletedTrackMemberInvited: {},
	GotRoleSelectMessage: { memberId: Schema.String, message: Select.Message },
	ClickedCancelRole: {},
	ClickedConfirmRole: {},
	/** Keyed by member and role: a pick made meanwhile is not the change that settled. */
	CompletedRoleChange: { ...roleChangeFields, ...done(Schema.Void) },
	GotRowMenuMessage: { menuId: Schema.String, message: Menu.Message },
	GotRemoveDialogMessage: { message: Dialog.Message },
	ClickedConfirmRemove: {},
	CompletedRemove: { name: Schema.String, ...done(Schema.Void) },
	GotRevokeDialogMessage: { message: Dialog.Message },
	ClickedConfirmRevoke: {},
	CompletedRevoke: { email: Schema.String, ...done(Schema.Void) },
	/** `revoked` false: the old invitation still stands; true: it is gone and the new one may not be. */
	CompletedResend: {
		id: Schema.String,
		email: Schema.String,
		isRevoked: Schema.Boolean,
		...done(Schema.Void),
	},
})
export type Message = typeof Message.Type
