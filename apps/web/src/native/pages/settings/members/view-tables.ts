// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Members tab's two tables: members with their role pickers and confirm strips, and pending invitations. */
import type { Html } from "@effect/ui/html"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuItemEntry } from "@maple/views/kit/MenuView"
import { PersonAvatar } from "@maple/views/kit/PersonAvatar"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { Select, type SelectEntry, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { TableCell, TableHead, TableRow, TruncatedTableCell } from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { denialReason } from "../../../../page/kit/session-grants"
import { orgRoleLabel, roleChangePrompt } from "../../../../page/settings/kit/org-membership"
import type { InvitationRow, MemberRow } from "../../../queries/settings-members"
import {
	canManage,
	holdsNoRole,
	isSavingFor,
	MANAGE_ROLES,
	type MembersQueries,
	MembersTabMessage as Msg,
	type MembersTabModel,
	type MembersTabProps,
	memberRoleKey,
	memberRoleName,
	roleEntriesOf,
} from "./model"

type H = Html.H<Msg>
export type Ctx = Readonly<{ model: MembersTabModel; props: MembersTabProps; queries: MembersQueries }>

/** One set of column widths for both tables, on a fixed layout. On a phone the date column
 *  collapses to nothing (not `hidden`: the confirm strip's colspan counts it). */
export const COLUMN = {
	role: "w-34 sm:w-36",
	date: "w-0 overflow-hidden max-sm:px-0 sm:w-36",
	actions: "w-12",
} as const

/** Without the actions column the date column ends the row, so it sits flush right. */
export const dateAlign = (hasActions: boolean): string | undefined => (hasActions ? undefined : "text-right")

/** `isInset`: the members column holds role selects, so both tables put values and headers at their text inset. */
const RoleText = (h: H, label: string, isInset: boolean) =>
	h.span.class(cn(typographyClass({ size: "xs", tone: "foreground" }), isInset && "px-2.5")).children(label)

export const RoleHead = (h: H, isInset: boolean) =>
	TableHead(h, [h.span.class(cn(isInset && "px-2.5")).children("Role")], COLUMN.role)

/** The date line under a name on a phone, where the date column collapses. */
const PhoneDate = (h: H, label: string, valueMs: number, timeZone: string) =>
	Typography(h, { as: "div", size: "xs", tone: "muted", truncate: true, className: "sm:hidden" }).children(
		`${label} ${formatDateInTimezone(valueMs, { timeZone })}`,
	)

const DateCell = (h: H, props: MembersTabProps, valueMs: number, hasActions: boolean) =>
	TableCell(
		h,
		cn(typographyClass({ size: "xs", tone: "muted" }), COLUMN.date, dateAlign(hasActions)),
	).children(
		Timestamp(h, {
			value: valueMs,
			timeZone: props.timeZone,
			nowMs: props.nowMs,
			label: formatDateInTimezone(valueMs, { timeZone: props.timeZone }),
		}),
	)

export const SkeletonRow = (h: H, index: number) =>
	TableRow(h)
		.key(`skeleton-${index}`)
		.children(
			TableCell(h).children(
				HStack(h, { gap: "3" }).children(
					Skeleton(h, { className: "size-6 rounded-full" }),
					h.div
						.class("space-y-1.5")
						.children(
							Skeleton(h, { className: "h-3 w-32" }),
							Skeleton(h, { className: "h-3 w-48" }),
						),
				),
			),
			TableCell(h).children(Skeleton(h, { className: "h-3 w-16" })),
			TableCell(h, COLUMN.date).children(Skeleton(h, { className: "h-3 w-20" })),
			TableCell(h),
		)

/** The member picker: the built-in roles, the organization's own under "Custom", then the way to manage them. */
const roleEntries = (queries: MembersQueries): ReadonlyArray<SelectEntry> => {
	const roles = roleEntriesOf(queries)
	const item = (role: (typeof roles)[number]): SelectOption => ({ value: role.key, label: role.name })
	const custom = Arr.filter(roles, (role) => !role.isBuiltIn)
	return [
		...Arr.flatMap(roles, (role): ReadonlyArray<SelectEntry> =>
			role.isBuiltIn ? [{ _tag: "Item", item: item(role) }] : [],
		),
		...(custom.length === 0
			? []
			: [{ _tag: "Group" as const, label: "Custom", items: Arr.map(custom, item) }]),
		{ _tag: "Separator" },
		{ _tag: "Item", item: { value: MANAGE_ROLES, label: "Manage roles" } },
	]
}

/** Under "No role": why the member can't do anything, and who can fix it. */
const NoRoleHint = (h: H, member: MemberRow, canEdit: boolean, isInset: boolean) =>
	holdsNoRole(member) &&
	Typography(h, {
		as: "div",
		size: "xs",
		tone: "muted",
		className: cn("mt-1 whitespace-normal", isInset && "px-2.5"),
	}).children(
		canEdit ? "Holds no permissions. Pick a role." : "Holds no permissions until an admin picks a role.",
	)

const RoleCell = (h: H, ctx: Ctx, member: MemberRow, canEdit: boolean) => {
	const isManager = canManage(ctx.props)
	if (!canEdit)
		return TableCell(h).children(
			RoleText(h, memberRoleName(ctx.queries, member), isManager),
			NoRoleHint(h, member, false, isManager),
		)
	const pending = ctx.model.pendingRole
	const isConfirming = pending?.memberId === member.id && pending._tag !== "Applying"
	const entries = roleEntries(ctx.queries)
	return TableCell(h).children(
		Select(h, {
			key: `member-role-${member.id}`,
			props: { id: `member-role-${member.id}`, value: memberRoleKey(member), entries },
			onEmit: { ChangedValue: ({ value }) => Msg.PickedRole({ memberId: member.id, value }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries,
						ariaLabel: `Role of ${member.name}`,
						size: "sm",
						isDisabled: isSavingFor(ctx.model, member.id),
						className: cn("w-full min-w-0", isConfirming && "border-primary"),
						renderValue: () => [memberRoleName(ctx.queries, member)],
					}),
				),
		}),
		NoRoleHint(h, member, true, true),
	)
}

/** A menu item's lock: disabled with the `members:manage` denial when the viewer may not use it. */
const lockedUnless = (isAllowed: boolean): Pick<MenuItemEntry<Msg>, "isDisabled" | "tooltip"> =>
	isAllowed ? {} : { isDisabled: true, tooltip: { content: [denialReason("members:manage")] } }

const ConfirmStrip = (h: H, member: MemberRow, pending: NonNullable<MembersTabModel["pendingRole"]>) => {
	const prompt =
		pending.ref._tag === "BuiltIn"
			? roleChangePrompt(member.name, pending.ref.clerkKey)
			: { question: `Give ${member.name} the ${pending.roleName} role?`, confirmLabel: "Change role" }
	return TableRow(
		h,
		"border-l-2 border-l-primary bg-surface-sunken hover:bg-surface-strong active:bg-surface-strong",
	)
		.key(`${member.id}-confirm`)
		.children(
			TableCell(h, "whitespace-normal leading-normal")
				.attr("colspan", "4")
				.children(
					HStack(h, {
						gap: "4",
						align: "center",
						justify: "between",
						wrap: true,
						className: "pl-9",
					}).children(
						h.p
							.class("flex min-w-0 flex-1 basis-64 items-start gap-2 text-xs text-foreground")
							.children(
								Icon(h, "CircleInfoIcon", {
									className: "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
								}),
								prompt.question,
							),
						HStack(h, { gap: "1.5", className: "ml-auto shrink-0" }).children(
							Button(
								h,
								{ variant: "ghost", size: "sm", isDisabled: pending._tag === "Saving" },
								["Cancel"],
							).on("click", Msg.ClickedCancelRole()),
							Button(h, { size: "sm", isLoading: pending._tag === "Saving" }, [
								prompt.confirmLabel,
							]).on("click", Msg.ClickedConfirmRole()),
						),
					),
				),
		)
}

export const MemberRows = (h: H, ctx: Ctx, member: MemberRow) => {
	const canEdit = canManage(ctx.props) && !member.isCurrentUser
	const pending = ctx.model.pendingRole
	const strip = pending?.memberId === member.id && pending._tag !== "Applying" ? pending : null
	const row = TableRow(h)
		.key(member.id)
		.children(
			TruncatedTableCell(h).children(
				HStack(h, { gap: "3" }).children(
					PersonAvatar(h, { name: member.name, imageUrl: member.imageUrl }),
					h.div.class("min-w-0").children(
						HStack(h, {
							align: "stretch",
							shrink: true,
							className: typographyClass({ size: "xs", weight: "medium" }),
						}).children(
							TruncatedText(h, { text: member.name }),
							member.isCurrentUser &&
								h.span.class("ml-1 shrink-0 text-muted-foreground").children("(you)"),
						),
						TruncatedText(h, {
							text: member.identifier,
							className: typographyClass({ size: "xs", tone: "muted" }),
						}),
						PhoneDate(h, "Joined", member.createdAtMs, ctx.props.timeZone),
					),
				),
			),
			RoleCell(h, ctx, member, canEdit),
			DateCell(h, ctx.props, member.createdAtMs, true),
			// Shown to every viewer; Remove is locked with the reason for one who cannot manage members.
			TableCell(h).children(
				!member.isCurrentUser &&
					RowActionsMenu(h, {
						key: `member-actions-${member.id}`,
						id: `member-actions-${member.id}`,
						label: `Actions for ${member.name}`,
						entries: [
							{
								_tag: "Item",
								value: "remove",
								label: "Remove",
								icon: "TrashIcon",
								variant: "destructive",
								...lockedUnless(canEdit),
							},
						],
						onEmit: () => Msg.PickedMemberAction({ memberId: member.id }),
					}),
			),
		)
	return strip === null ? [row] : [row, ConfirmStrip(h, member, strip)]
}

export const InvitationTableRow = (h: H, ctx: Ctx, invitation: InvitationRow) => {
	const isManager = canManage(ctx.props)
	const isResending = ctx.model.resending.includes(invitation.id)
	return TableRow(h)
		.key(invitation.id)
		.children(
			TruncatedTableCell(h).children(
				HStack(h, { gap: "3" }).children(
					PersonAvatar(h, { name: invitation.email }),
					h.div
						.class("min-w-0")
						.children(
							TruncatedText(h, { text: invitation.email, className: "text-xs" }),
							PhoneDate(h, "Invited", invitation.createdAtMs, ctx.props.timeZone),
						),
				),
			),
			TableCell(h).children(RoleText(h, orgRoleLabel(invitation.role), isManager)),
			// The absolute date, as on Joined above; the age is in its hover card.
			DateCell(h, ctx.props, invitation.createdAtMs, isManager),
			isManager &&
				TableCell(h).children(
					RowActionsMenu(h, {
						key: `invitation-actions-${invitation.id}`,
						id: `invitation-actions-${invitation.id}`,
						label: `Actions for ${invitation.email}`,
						entries: [
							{
								_tag: "Item",
								value: "resend",
								label: isResending ? "Resending" : "Resend",
								icon: "ArrowRotateAnticlockwiseIcon",
								isDisabled: isResending,
							},
							{
								_tag: "Item",
								value: "revoke",
								label: "Revoke",
								icon: "TrashIcon",
								variant: "destructive",
								isDisabled: isResending,
							},
						],
						onEmit: (event) =>
							Msg.PickedInvitationAction({
								invitationId: invitation.id,
								value: event._tag === "SelectedItem" ? event.value : "",
							}),
					}),
				),
		)
}
