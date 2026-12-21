/** The Members tab: the organization's members and pending invitations, invites, role changes and removals. */
import { Html } from "effect/ui/html"
import { Array as Arr, Option, String as Str } from "effect"
import { orgRoleNoun, toOrgRole } from "./org-membership"
import { findRole, type RoleEntry, rolesHref } from "../roles/roles"
import { Navigate, toast } from "../../../app-requests"
import { ReadClerkOrganization, ReadOrganizationAdmins } from "../../../queries/settings-general"
import { ListInvitations, ListMembers } from "../../../queries/settings-members"
import { ListOrgRoles } from "../../../queries/settings-roles"
import {
	InviteMember,
	RemoveMember,
	ResendInvitation,
	RetryInvitations,
	RetryMembers,
	RetryMembersOrg,
	RetryRoles,
	RevokeInvitation,
	SetMemberRole,
	TrackMemberInvited,
} from "./commands"
import {
	canLoadMore,
	canManage,
	findInvitation,
	findMember,
	isSavingFor,
	MANAGE_ROLES,
	MEMBERS_TAB_ENTRY,
	memberRoleKey,
	MembersTabEvents,
	MembersTabMessage,
	MembersTabModel,
	MembersTabProps,
	type PendingRoleChange,
	roleEntriesOf,
} from "./model"
import { membersTabView } from "./view"

export const MembersTabDef = Html.component({
	name: "MembersTab",
	props: MembersTabProps,
	model: MembersTabModel,
	message: MembersTabMessage,
	events: MembersTabEvents,
	queries: {
		org: { query: ReadClerkOrganization, args: ({ props }) => ({ orgId: props.orgId }) },
		members: { query: ListMembers, args: ({ props }) => ({ orgId: props.orgId }) },
		// Clerk answers 403 to a member reading pending invitations; the section only shows for managers.
		invitations: {
			query: ListInvitations,
			args: ({ props }) => (canManage(props) ? { orgId: props.orgId } : undefined),
		},
		roles: { query: ListOrgRoles, args: ({ props }) => ({ orgId: props.orgId }) },
		// The notice names an admin to ask, so only a viewer who cannot manage members reads them.
		admins: {
			query: ReadOrganizationAdmins,
			args: ({ props }) => (canManage(props) ? undefined : { orgId: props.orgId }),
		},
	},
})

type MembersTabImpl = Parameters<typeof MembersTabDef.make>[0]

/** Making someone an admin is asked on the confirm strip first; any other role applies at once. */
const isSensitiveChange = (role: RoleEntry): boolean => role.key === "admin"

const changeOf = ({ _tag, ...change }: PendingRoleChange) => change

const update: MembersTabImpl["update"] = {
	ClickedRetryOrg: ($) => $.run(RetryMembersOrg.make({})),
	ClickedRetryMembers: ($) => $.run(RetryMembers.make({})),
	ClickedRetryInvitations: ($) => $.run(RetryInvitations.make({})),
	ClickedRetryRoles: ($) => $.run(RetryRoles.make({})),
	ClickedLoadMoreMembers: ($) => (canLoadMore($.queries.members) ? $.loadMore("members") : $.model),
	ClickedLoadMoreInvitations: ($) =>
		canLoadMore($.queries.invitations) ? $.loadMore("invitations") : $.model,
	// Held open while the invite is out, so its answer lands in the dialog that sent it.
	ClosedInvite: ($) => ($.model.isInviting ? $.model : $.emit(MembersTabEvents.ClosedInvite())),
	ChangedInviteEmail: ($, { value }) => $.evolve({ inviteEmail: value }),
	ChangedInviteRole: ($, { value }) => $.evolve({ inviteRole: toOrgRole(value) }),
	SubmittedInvite: ($) => {
		const email = Str.trim($.model.inviteEmail)
		return $.model.isInviting || email.length === 0 || !canManage($.props)
			? $.model
			: $.evolve({ isInviting: true }).run(InviteMember.make({ email, role: $.model.inviteRole }))
	},
	SucceededInvite: ($, { email, role }) =>
		$.evolve({ isInviting: false, inviteEmail: "", inviteRole: "org:member" })
			.emit(MembersTabEvents.ClosedInvite())
			.run(toast("success", `Invitation sent to ${email}`))
			.run(TrackMemberInvited.make({ role })),
	FailedInvite: ($, { error }) => $.evolve({ isInviting: false }).run(toast("error", error)),
	PickedRole: ($, { memberId, value }) =>
		Option.match(findMember($.queries, memberId), {
			onNone: () => $.model,
			onSome: (member) => {
				if (value === memberRoleKey(member)) return $.model
				if (value === MANAGE_ROLES)
					return $.run(Navigate.make({ url: rolesHref(), isReplace: false }))
				// One save per member: a pick while one saves is dropped.
				if (!canManage($.props) || member.isCurrentUser || isSavingFor($.model, memberId))
					return $.model
				return Option.match(findRole(roleEntriesOf($.queries), value), {
					onNone: () => $.model,
					onSome: (role) => {
						const change = {
							memberId: member.id,
							userId: member.userId,
							name: member.name,
							next: role.key,
							roleName: role.name,
							ref: role.ref,
						}
						return isSensitiveChange(role)
							? $.evolve({ pendingRole: { _tag: "Confirming", ...change } })
							: $.evolve({ pendingRole: { _tag: "Applying", ...change } }).run(
									SetMemberRole.make(change),
								)
					},
				})
			},
		}),
	ClickedCancelRole: ($) =>
		$.model.pendingRole?._tag === "Saving" ? $.model : $.evolve({ pendingRole: null }),
	ClickedConfirmRole: ($) => {
		const pending = $.model.pendingRole
		if (pending === null || pending._tag === "Saving") return $.model
		const change = changeOf(pending)
		return $.evolve({ pendingRole: { _tag: "Saving", ...change } }).run(SetMemberRole.make(change))
	},
	SucceededRoleChange: ($, change) => {
		const pending = $.model.pendingRole
		const isShown =
			pending !== null &&
			pending._tag !== "Confirming" &&
			pending.memberId === change.memberId &&
			pending.next === change.next
		return $.evolve({ pendingRole: isShown ? null : pending }).run(
			toast(
				"success",
				change.ref._tag === "BuiltIn"
					? `${change.name} is now ${orgRoleNoun(change.ref.clerkKey)}`
					: `${change.name} now holds ${change.roleName}`,
			),
		)
	},
	// A confirmed change goes back to its strip to try again; one applied at once just stops.
	FailedRoleChange: ($, { error, _tag, ...change }) => {
		const pending = $.model.pendingRole
		const isShown =
			pending !== null &&
			pending._tag !== "Confirming" &&
			pending.memberId === change.memberId &&
			pending.next === change.next
		return (
			isShown
				? $.evolve({
						pendingRole: pending._tag === "Saving" ? { _tag: "Confirming", ...change } : null,
					})
				: $
		).run(toast("error", error))
	},
	PickedMemberAction: ($, { memberId }) =>
		Option.match(findMember($.queries, memberId), {
			onNone: () => $.model,
			onSome: (row) =>
				!canManage($.props) || row.isCurrentUser
					? $.model
					: $.evolve({ removing: { id: row.id, name: row.name }, isRemoveOpen: true }),
		}),
	PickedInvitationAction: ($, { invitationId, value }) =>
		Option.match(findInvitation($.queries, invitationId), {
			onNone: () => $.model,
			onSome: (row) =>
				value === "revoke"
					? $.evolve({ revoking: row, isRevokeOpen: true })
					: value !== "resend" || $.model.resending.includes(row.id)
						? $.model
						: $.evolve({ resending: [...$.model.resending, row.id] }).run(
								ResendInvitation.make({
									id: row.id,
									email: row.email,
									role: toOrgRole(row.role),
								}),
							),
		}),
	ClosedRemove: ($) => ($.model.isRemoving ? $.model : $.evolve({ isRemoveOpen: false })),
	ClickedConfirmRemove: ($) =>
		$.model.removing === null || $.model.isRemoving
			? $.model
			: $.evolve({ isRemoving: true }).run(
					RemoveMember.make({ memberId: $.model.removing.id, name: $.model.removing.name }),
				),
	SucceededRemove: ($, { name }) =>
		$.evolve({ isRemoving: false, isRemoveOpen: false, removing: null }).run(
			toast("success", `${name} removed`),
		),
	// The confirmation stays open with its member selected so the admin can retry.
	FailedRemove: ($, { error }) => $.evolve({ isRemoving: false }).run(toast("error", error)),
	ClosedRevoke: ($) => ($.model.isRevoking ? $.model : $.evolve({ isRevokeOpen: false })),
	ClickedConfirmRevoke: ($) =>
		$.model.revoking === null || $.model.isRevoking
			? $.model
			: $.evolve({ isRevoking: true }).run(
					RevokeInvitation.make({ id: $.model.revoking.id, email: $.model.revoking.email }),
				),
	SucceededRevoke: ($, { email }) =>
		$.evolve({ isRevoking: false, isRevokeOpen: false, revoking: null }).run(
			toast("success", `Invitation to ${email} revoked`),
		),
	FailedRevoke: ($, { error }) => $.evolve({ isRevoking: false }).run(toast("error", error)),
	SettledResend: ($, { id, email, error }) =>
		$.evolve({ resending: Arr.filter($.model.resending, (entry) => entry !== id) }).run(
			error === null ? toast("success", `Invitation resent to ${email}`) : toast("error", error),
		),
}

const view: MembersTabImpl["view"] = (h, model) => membersTabView(h, model, h.props, h.queries)

export const MembersTab = MembersTabDef.make({ init: () => MEMBERS_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededMembersTab = (seed: Partial<MembersTabModel>) =>
	MembersTabDef.make({ init: () => ({ ...MEMBERS_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const membersTabLayers = [
	ListMembers.layer,
	ListInvitations.layer,
	ListOrgRoles.layer,
	RetryMembersOrg.layer,
	RetryMembers.layer,
	RetryInvitations.layer,
	RetryRoles.layer,
	InviteMember.layer,
	TrackMemberInvited.layer,
	SetMemberRole.layer,
	RemoveMember.layer,
	RevokeInvitation.layer,
	ResendInvitation.layer,
] as const
