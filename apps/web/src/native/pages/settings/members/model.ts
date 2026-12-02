// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Members tab's props, Model, messages and events, and what its view and update derive. */
import type { RoleListResponse } from "@maple/domain/http"
import { RoleRef } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { orgRoleKeys, toOrgRole } from "../../../../page/settings/kit/org-membership"
import {
	builtInEntries,
	builtInKeyOf,
	findRole,
	type RoleEntry,
	roleEntries,
} from "../../../../page/settings/roles/roles"
import type { AdminsInfo, OrgInfo } from "../../../queries/settings-general"
import {
	InvitationRow,
	type MemberRow,
	type MembersPage,
	type InvitationsPage,
} from "../../../queries/settings-members"

export const OrgRole = Schema.Literals(orgRoleKeys)
export type OrgRole = typeof OrgRole.Type

export const MembersTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The session answered: only then does the tab say what the viewer lacks. */
	isKnownMember: Schema.Boolean,
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** The invite dialog, held open by the page header's button. */
	isInviteOpen: Schema.Boolean,
})
export type MembersTabProps = typeof MembersTabProps.Type

const roleChangeFields = {
	memberId: Schema.String,
	userId: Schema.String,
	name: Schema.String,
	next: Schema.String,
	roleName: Schema.String,
	ref: RoleRef,
}
export const RoleChange = Schema.Struct(roleChangeFields)
export type RoleChange = typeof RoleChange.Type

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

export const MembersTabModel = Schema.Struct({
	inviteEmail: Schema.String,
	inviteRole: OrgRole,
	isInviting: Schema.Boolean,
	pendingRole: Schema.NullOr(PendingRoleChange),
	removing: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
	isRemoveOpen: Schema.Boolean,
	isRemoving: Schema.Boolean,
	revoking: Schema.NullOr(InvitationRow),
	isRevokeOpen: Schema.Boolean,
	isRevoking: Schema.Boolean,
	resending: Schema.Array(Schema.String),
})
export type MembersTabModel = typeof MembersTabModel.Type

export const MEMBERS_TAB_ENTRY: MembersTabModel = {
	inviteEmail: "",
	inviteRole: "org:member",
	isInviting: false,
	pendingRole: null,
	removing: null,
	isRemoveOpen: false,
	isRemoving: false,
	revoking: null,
	isRevokeOpen: false,
	isRevoking: false,
	resending: [],
}

const failed = { error: Schema.String }

export const MembersTabMessage = UiSchema.TaggedEnum({
	ClickedLoadMoreMembers: {},
	ClickedLoadMoreInvitations: {},
	ClosedInvite: {},
	ChangedInviteEmail: { value: Schema.String },
	ChangedInviteRole: { value: Schema.String },
	SubmittedInvite: {},
	SucceededInvite: { email: Schema.String, role: OrgRole },
	FailedInvite: failed,
	PickedRole: { memberId: Schema.String, value: Schema.String },
	ClickedCancelRole: {},
	ClickedConfirmRole: {},
	/** Keyed by member and role: a pick made meanwhile is not the change that settled. */
	SucceededRoleChange: roleChangeFields,
	FailedRoleChange: { ...roleChangeFields, error: Schema.String },
	PickedMemberAction: { memberId: Schema.String },
	PickedInvitationAction: { invitationId: Schema.String, value: Schema.String },
	ClosedRemove: {},
	ClickedConfirmRemove: {},
	SucceededRemove: { name: Schema.String },
	FailedRemove: failed,
	ClosedRevoke: {},
	ClickedConfirmRevoke: {},
	SucceededRevoke: { email: Schema.String },
	FailedRevoke: failed,
	/** `isRevoked` false: the old invitation still stands; true: it is gone and the new one may not be. */
	SettledResend: {
		id: Schema.String,
		email: Schema.String,
		isRevoked: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	},
})
export type MembersTabMessage = typeof MembersTabMessage.Type

/** The invite dialog closed: the page stops holding it open. */
export const MembersTabEvents = UiSchema.TaggedEnum({ ClosedInvite: {} })
export type MembersTabEvents = typeof MembersTabEvents.Type

/** The viewer may invite, remove and re-role members (`members:manage`). */
export const canManage = (props: Pick<MembersTabProps, "grants">): boolean =>
	Policy.can(props.grants, "members:manage")

type More =
	| Readonly<{ _tag: "End" | "Available" | "Loading" }>
	| Readonly<{ _tag: "Failed"; error: LoadFailure }>
type Paged<P, Row> = AsyncResult.AsyncResult<
	Readonly<{ items: ReadonlyArray<Row>; pages: ReadonlyArray<P>; more: More }>,
	LoadFailure
>

export type MembersQueries = Readonly<{
	org: AsyncResult.AsyncResult<OrgInfo | null, LoadFailure>
	members: Paged<MembersPage, MemberRow>
	invitations: Paged<InvitationsPage, InvitationRow>
	roles: AsyncResult.AsyncResult<RoleListResponse, LoadFailure>
	admins: AsyncResult.AsyncResult<AdminsInfo, LoadFailure>
}>

export type ListView<Row> = Readonly<{ rows: ReadonlyArray<Row>; hasMore: boolean; isLoadingMore: boolean }>

const listOf = <P, Row>(result: Paged<P, Row>): ListView<Row> | null =>
	AsyncResult.isSuccess(result)
		? {
				rows: result.value.items,
				hasMore: result.value.more._tag !== "End",
				isLoadingMore: result.value.more._tag === "Loading",
			}
		: null

export const membersOf = (queries: Pick<MembersQueries, "members">) => listOf(queries.members)
export const invitationsOf = (queries: Pick<MembersQueries, "invitations">) => listOf(queries.invitations)

/** A Load more may start: the list has a next page and is neither loading it nor reading page 1 again. */
export const canLoadMore = <P, Row>(result: Paged<P, Row>): boolean =>
	AsyncResult.isSuccess(result) &&
	!result.waiting &&
	(result.value.more._tag === "Available" || result.value.more._tag === "Failed")

/** `null` until the organization read answers; then whether there is one. */
export const hasOrganizationOf = (queries: Pick<MembersQueries, "org">): boolean | null =>
	AsyncResult.isSuccess(queries.org) ? queries.org.value !== null : null

export const orgNameOf = (queries: Pick<MembersQueries, "org">): string =>
	AsyncResult.isSuccess(queries.org) ? (queries.org.value?.name ?? "") : ""

export const adminNameOf = (queries: Pick<MembersQueries, "admins">): string | null =>
	AsyncResult.isSuccess(queries.admins) ? queries.admins.value.firstAdminName : null

/** The picker's value that opens the Roles tab instead of choosing a role. */
export const MANAGE_ROLES = "manage-roles"

/** The roles the picker lists: built-in first, then the organization's own once the list answers. */
export const roleEntriesOf = (queries: Pick<MembersQueries, "roles">): ReadonlyArray<RoleEntry> =>
	AsyncResult.isSuccess(queries.roles) ? roleEntries(queries.roles.value) : builtInEntries

/** A member's role as a picker key: a built-in role's name, or the custom role's id. */
export const memberRoleKey = (member: MemberRow): string =>
	member.role === Policy.CUSTOM_ROLE_CLERK_KEY
		? (member.customRoleId ?? Policy.CUSTOM_ROLE_CLERK_KEY)
		: Option.getOrElse(builtInKeyOf(toOrgRole(member.role)), () => member.role)

/** On `org:custom` with no role on the membership (its role was deleted mid-change): they hold nothing. */
export const holdsNoRole = (member: MemberRow): boolean =>
	member.role === Policy.CUSTOM_ROLE_CLERK_KEY && member.customRoleId === null

/** A member's role by name; a custom role the list does not name reads "Custom". */
export const memberRoleName = (queries: Pick<MembersQueries, "roles">, member: MemberRow): string =>
	holdsNoRole(member)
		? "No role"
		: Option.match(findRole(roleEntriesOf(queries), memberRoleKey(member)), {
				onNone: () => "Custom",
				onSome: (role) => role.name,
			})

/** A role change for the member is on its way (confirmed, or applied without a strip). */
export const isSavingFor = (model: Pick<MembersTabModel, "pendingRole">, memberId: string): boolean =>
	model.pendingRole !== null &&
	model.pendingRole._tag !== "Confirming" &&
	model.pendingRole.memberId === memberId

export const findMember = (queries: Pick<MembersQueries, "members">, id: string) =>
	Arr.findFirst(membersOf(queries)?.rows ?? [], (row) => row.id === id)

export const findInvitation = (queries: Pick<MembersQueries, "invitations">, id: string) =>
	Arr.findFirst(invitationsOf(queries)?.rows ?? [], (row) => row.id === id)
