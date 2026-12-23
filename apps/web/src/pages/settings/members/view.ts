/** The Members tab's view: the notice, the members and invitations sections and the three dialogs. */
import type { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, type FieldIds, FieldInput, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { orgRoleLabel } from "./org-membership"
import { AccountSectionSkeleton, AdminOnlyNotice, NoOrganization } from "../../../kit/AccountSkeleton"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { failureOf } from "../../../queries/result"
import {
	adminNameOf,
	canManage,
	hasOrganizationOf,
	invitationsOf,
	type MembersQueries,
	MembersTabMessage as Msg,
	type MembersTabModel,
	type MembersTabProps,
	membersOf,
	orgNameOf,
} from "./model"
import {
	COLUMN,
	type Ctx,
	dateAlign,
	InvitationTableRow,
	MemberRows,
	RoleHead,
	SkeletonRow,
} from "./view-tables"

type H = Html.H<Msg>

export const MEMBERS_DESCRIPTION = "Admins manage billing, keys and members."

/** An invitation offers the built-in roles only: Clerk sends it, and a custom role is set afterwards. */
const INVITE_ROLE_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(
	Policy.builtInRoles,
	(entry): SelectEntry => ({ _tag: "Item", item: { value: entry.clerkKey, label: entry.label } }),
)

const LoadMore = (h: H, isLoading: boolean, onClick: Msg) =>
	HStack(h, { align: "stretch", justify: "center", className: "border-t p-2" }).children(
		Button(h, { variant: "ghost", size: "sm", isLoading }, ["Load more"]).on("click", onClick),
	)

const MembersSection = (h: H, ctx: Ctx) => {
	const list = membersOf(ctx.queries)
	const rows = list?.rows ?? []
	const membersFailure = failureOf(ctx.queries.members)
	const rolesFailure = failureOf(ctx.queries.roles)
	// Only before the first answer: a loaded list, even an empty one, stays while it reads again.
	const isLoading = rows.length === 0 && AsyncResult.isInitial(ctx.queries.members)
	return SettingsSection(h, { id: "settings-members", title: "Members", isLead: true, padded: false }, [
		...(rows.length === 0 && membersFailure !== null
			? [
					ErrorState(h, {
						failure: membersFailure,
						title: "Couldn't load members",
						variant: "row",
						onRetry: Msg.ClickedRetryMembers(),
						className: "m-4",
					}),
				]
			: [
					Table(h, { className: "table-fixed" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Member"]),
								RoleHead(h, canManage(ctx.props)),
								TableHead(h, ["Joined"], cn(COLUMN.date, dateAlign(true))),
								TableHead(h, [], COLUMN.actions),
							),
						),
						TableBody(h).children(
							isLoading ? Arr.map([0, 1, 2], (index) => SkeletonRow(h, index)) : [],
							Arr.flatMap(rows, (member) => MemberRows(h, ctx, member)),
						),
					),
					...(list !== null && list.hasMore
						? [LoadMore(h, list.isLoadingMore, Msg.ClickedLoadMoreMembers())]
						: []),
				]),
		...(rolesFailure !== null
			? [
					ErrorState(h, {
						failure: rolesFailure,
						title: "Couldn't load custom roles",
						variant: "row",
						onRetry: Msg.ClickedRetryRoles(),
						className: "m-4",
					}),
				]
			: []),
	])
}

const InvitationsSection = (h: H, ctx: Ctx) => {
	const list = invitationsOf(ctx.queries)
	const invitationsFailure = failureOf(ctx.queries.invitations)
	if (list === null && invitationsFailure !== null)
		return [
			SettingsSection(
				h,
				{
					id: "settings-invitations",
					title: "Invitations",
					description: [
						"Sent but not yet accepted. Resend issues a fresh invitation and revokes the old one.",
					],
					padded: false,
				},
				[
					ErrorState(h, {
						failure: invitationsFailure,
						title: "Couldn't load invitations",
						variant: "row",
						onRetry: Msg.ClickedRetryInvitations(),
						className: "m-4",
					}),
				],
			),
		]
	if (list === null || list.rows.length === 0) return []
	const isManager = canManage(ctx.props)
	return [
		SettingsSection(
			h,
			{
				id: "settings-invitations",
				title: "Invitations",
				description: [
					"Sent but not yet accepted. Resend issues a fresh invitation and revokes the old one.",
				],
				padded: false,
			},
			[
				Table(h, { className: "table-fixed" }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Email"]),
							RoleHead(h, isManager),
							TableHead(h, ["Invited"], cn(COLUMN.date, dateAlign(isManager))),
							isManager && TableHead(h, [], COLUMN.actions),
						),
					),
					TableBody(h).children(
						Arr.map(list.rows, (invitation) => InvitationTableRow(h, ctx, invitation)),
					),
				),
				...(list.hasMore ? [LoadMore(h, list.isLoadingMore, Msg.ClickedLoadMoreInvitations())] : []),
			],
		),
	]
}

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}
const EMAIL_IDS: FieldIds = {
	control: "invite-email",
	label: "invite-email-label",
	error: "invite-email-error",
}
const ROLE_IDS: FieldIds = {
	control: "invite-role-trigger",
	label: "invite-role-label",
	error: "invite-role-error",
}

const InviteDialog = (h: H, ctx: Ctx) => {
	const email = ctx.model.inviteEmail
	const emailState: FieldState = { ...IDLE, isFilled: email !== "", isDirty: email !== "" }
	const roleState: FieldState = { ...IDLE, isFilled: true }
	return FormDialog(h, {
		id: "invite-member",
		open: ctx.props.isInviteOpen,
		onClose: Msg.ClosedInvite(),
		title: "Invite member",
		description: `Send an invitation to join ${orgNameOf(ctx.queries)}.`,
		onSubmit: Msg.SubmittedInvite(),
		submitLabel: "Send invitation",
		isPending: ctx.model.isInviting,
		isSubmitDisabled: Str.trim(email).length === 0,
		fields: [
			Field(h, { state: emailState }).children(
				FieldLabel(h, { ids: EMAIL_IDS, state: emailState }).children("Email address"),
				FieldInput(h, { ids: EMAIL_IDS, state: emailState })
					.attr("type", "email")
					.attr("placeholder", "colleague@example.com")
					.value(email)
					.on("input", ({ value }) => Msg.ChangedInviteEmail({ value })),
			),
			Select(h, {
				key: "invite-role",
				props: { id: "invite-role", value: ctx.model.inviteRole, entries: INVITE_ROLE_ENTRIES },
				onEmit: { ChangedValue: ({ value }) => Msg.ChangedInviteRole({ value }) },
				view: (select) =>
					Field(h, { state: roleState }).children(
						FieldLabel(h, { ids: ROLE_IDS, state: roleState }).children("Role"),
						SelectView(h, select, {
							entries: INVITE_ROLE_ENTRIES,
							labelledBy: "invite-role-label",
							className: "w-full",
							renderValue: (value) => [orgRoleLabel(value)],
						}),
					),
			}),
		],
	})
}

const Dialogs = (h: H, ctx: Ctx) => [
	InviteDialog(h, ctx),
	ConfirmDialog(h, {
		id: "invitation-revoke",
		open: ctx.model.isRevokeOpen,
		onClose: Msg.ClosedRevoke(),
		title: `Revoke the invitation to ${ctx.model.revoking?.email ?? "this person"}?`,
		description: "The link stops working. You can invite them again later.",
		confirmLabel: "Revoke invitation",
		isPending: ctx.model.isRevoking,
		onConfirm: Msg.ClickedConfirmRevoke(),
	}),
	ConfirmDialog(h, {
		id: "member-remove",
		open: ctx.model.isRemoveOpen,
		onClose: Msg.ClosedRemove(),
		title: `Remove ${ctx.model.removing?.name ?? "this member"}?`,
		description:
			"They lose access to this organization right away. Alert destinations they created, other than email, are turned off, so check the rules that use them. You can invite them again later.",
		confirmLabel: "Remove member",
		isPending: ctx.model.isRemoving,
		onConfirm: Msg.ClickedConfirmRemove(),
	}),
]

const LoadingSkeleton = (h: H) =>
	AccountSectionSkeleton(h, [
		SkeletonList(h, {
			rows: 3,
			gap: "3",
			renderRow: () =>
				HStack(h, { gap: "3" }).children(
					Skeleton(h, { className: "size-8 rounded-full" }),
					h.div
						.class("space-y-1.5")
						.children(
							Skeleton(h, { className: "h-3.5 w-32" }),
							Skeleton(h, { className: "h-3 w-48" }),
						),
				),
		}),
	])

export const membersTabView = (
	h: H,
	model: MembersTabModel,
	props: MembersTabProps,
	queries: MembersQueries,
) => {
	const orgFailure = failureOf(queries.org)
	if (orgFailure !== null)
		return ErrorState(h, {
			failure: orgFailure,
			title: "Couldn't load organization",
			onRetry: Msg.ClickedRetryOrg(),
		})
	const hasOrganization = hasOrganizationOf(queries)
	if (hasOrganization === null) return LoadingSkeleton(h)
	if (!hasOrganization) return NoOrganization(h, "Select or create an organization to manage members.")
	const ctx: Ctx = { model, props, queries }
	return SettingsSections(h, [
		...AdminOnlyNotice(h, {
			isKnownMember: props.isKnownMember && !canManage(props),
			permission: "members:manage",
			adminName: adminNameOf(queries),
		}),
		MembersSection(h, ctx),
		...InvitationsSection(h, ctx),
		...Dialogs(h, ctx),
	])
}
