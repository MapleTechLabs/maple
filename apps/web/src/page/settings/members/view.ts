import * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import { orgRoleLabel, roleChangePrompt } from "../../../native/pages/settings/members/org-membership"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { AsyncData, Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { confirmDialog } from "@maple/views/ui/confirm-dialog"
import { personAvatar } from "@maple/views/ui/person-avatar"
import { field, type FieldIds, fieldLabel, input, type FieldState } from "@maple/views/ui/field"
import * as Field from "@maple/views/ui/field"
import { formDialog } from "@maple/views/ui/form-dialog"
import { icon } from "@maple/views/ui/icon"
import * as Menu from "@maple/views/ui/menu"
import type { MenuItemEntry } from "@maple/views/ui/menu-view"
import { rowActionsMenu } from "@maple/views/ui/row-actions-menu"
import * as SelectView from "@maple/views/ui/select-view"
import { skeleton, skeletonList } from "@maple/views/ui/skeleton"
import {
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
	truncatedTableCell,
} from "@maple/views/ui/table"
import { truncatedText } from "@maple/views/ui/truncated-text"
import { accountSectionSkeleton, noOrganization } from "../kit/account-skeleton"
import { adminOnlyNotice } from "../kit/members"
import { settingsSection, settingsSections } from "../../kit/settings-section"
import { canManage, type InvitationRow, type MemberRow, Message, type Model } from "./model"
import {
	hasMore,
	holdsNoRole,
	isSavingFor,
	MANAGE_ROLES,
	memberRoleKey,
	memberRoleName,
	roleEntriesOf,
	roleSelectFor,
} from "./update"
import { denialTooltipContent, gatedControl } from "../../kit/session-grants"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack } from "@maple/views/ui/stack"
import { timestamp } from "@maple/views/ui/timestamp"
import { Array as Arr, String as Str } from "effect"

type H = HtmlBuilder<Message>
type Inputs = Readonly<{ nowMs: number; timeZone: string; isKnownMember: boolean }>

/** An invitation offers the built-in roles only: Clerk sends it, and a custom role is set afterwards. */
const INVITE_ROLE_ENTRIES: ReadonlyArray<SelectView.SelectEntry> = Arr.map(
	Policy.builtInRoles,
	(entry): SelectView.SelectEntry => ({
		_tag: "Item",
		item: { value: entry.clerkKey, label: entry.label },
	}),
)

/** The member picker: the built-in roles, the organization's own under "Custom", then the way to manage them. */
const roleEntries = (model: Model): ReadonlyArray<SelectView.SelectEntry> => {
	const roles = roleEntriesOf(model)
	const item = (role: (typeof roles)[number]): SelectView.SelectOption => ({
		value: role.key,
		label: role.name,
	})
	const custom = Arr.filter(roles, (role) => !role.isBuiltIn)
	return [
		...Arr.flatMap(roles, (role): ReadonlyArray<SelectView.SelectEntry> =>
			role.isBuiltIn ? [{ _tag: "Item", item: item(role) }] : [],
		),
		...(custom.length === 0
			? []
			: [{ _tag: "Group" as const, label: "Custom", items: Arr.map(custom, item) }]),
		{ _tag: "Separator" },
		{ _tag: "Item", item: { value: MANAGE_ROLES, label: "Manage roles" } },
	]
}

/** `isInset`: the members column holds role selects, so both tables put values and headers at their text inset. */
const roleText = (h: H, label: string, isInset: boolean): Html =>
	h.span([h.Class(cn(typographyClass({ size: "xs", tone: "foreground" }), isInset && "px-2.5"))], [label])

const roleHead = (h: H, isInset: boolean): Html =>
	tableHead(h, [h.span([h.Class(cn(isInset && "px-2.5"))], ["Role"])], COLUMN.role)

/** One set of column widths for the members and invitations tables, on a fixed layout. On a phone
 *  the date column collapses to nothing (not `hidden`: the confirm strip's colspan counts it) and
 *  the role column narrows, so the name keeps the spare width. */
const COLUMN = {
	role: "w-34 sm:w-36",
	date: "w-0 overflow-hidden max-sm:px-0 sm:w-36",
	actions: "w-12",
} as const

/** Without the actions column the date column ends the row, so it sits flush right. */
const dateAlign = (hasActions: boolean): string | undefined => (hasActions ? undefined : "text-right")

/** The date line under a name on a phone, where the date column collapses. */
const phoneDate = (h: H, label: string, valueMs: number, timeZone: string): Html =>
	typography(h, { as: "div", size: "xs", tone: "muted", truncate: true, className: "sm:hidden" }, [
		`${label} ${formatDateInTimezone(valueMs, { timeZone })}`,
	])

const loadMore = (h: H, isLoading: boolean, onClick: Message): Html =>
	hstack(h, { align: "stretch", justify: "center", className: "border-t p-2" }, [
		button(h, { variant: "ghost", size: "sm", isLoading, attributes: [h.OnClick(onClick)] }, [
			"Load more",
		]),
	])

const skeletonRow = (h: H, hasActions: boolean, index: number): Html =>
	tableRow(
		h,
		[
			tableCell(h, [
				hstack(h, { gap: "3" }, [
					skeleton(h, "size-6 rounded-full"),
					h.div([h.Class("space-y-1.5")], [skeleton(h, "h-3 w-32"), skeleton(h, "h-3 w-48")]),
				]),
			]),
			tableCell(h, [skeleton(h, "h-3 w-16")]),
			tableCell(h, [skeleton(h, cn("h-3 w-20", !hasActions && "ml-auto"))], COLUMN.date),
			...(hasActions ? [tableCell(h, [])] : []),
		],
		undefined,
		[h.Key(`skeleton-${index}`)],
	)

/** Under "No role": why the member can't do anything, and who can fix it. */
const noRoleHint = (h: H, member: MemberRow, canEdit: boolean, isInset: boolean): ReadonlyArray<Html> =>
	holdsNoRole(member)
		? [
				typography(
					h,
					{
						as: "div",
						size: "xs",
						tone: "muted",
						className: cn("mt-1 whitespace-normal", isInset && "px-2.5"),
					},
					[
						canEdit
							? "Holds no permissions. Pick a role."
							: "Holds no permissions until an admin picks a role.",
					],
				),
			]
		: []

const roleCell = (h: H, model: Model, member: MemberRow, canEdit: boolean): Html => {
	if (!canEdit)
		return tableCell(h, [
			roleText(h, memberRoleName(model, member), canManage(model)),
			...noRoleHint(h, member, false, canManage(model)),
		])
	const isConfirming = model.pendingRole?.memberId === member.id && model.pendingRole._tag !== "Applying"
	return tableCell(h, [
		h.submodel({
			slotId: `member-role-${member.id}`,
			model: { ...roleSelectFor(model, member), value: memberRoleKey(member) },
			view: SelectView.view,
			toParentMessage: (message) => Message.GotRoleSelectMessage({ memberId: member.id, message }),
			viewInputs: {
				entries: roleEntries(model),
				ariaLabel: `Role of ${member.name}`,
				size: "sm",
				isDisabled: isSavingFor(model, member.id),
				className: cn("w-full min-w-0", isConfirming && "border-primary"),
				renderValue: () => [memberRoleName(model, member)],
				toView: (parts) => h.div([h.Class("contents")], parts),
			},
		}),
		...noRoleHint(h, member, true, true),
	])
}

/** A menu item's lock: disabled with the `members:manage` denial when the viewer may not use it. */
const lockedUnless = (h: H, isAllowed: boolean): Pick<MenuItemEntry, "isDisabled" | "tooltip"> =>
	isAllowed ? {} : { isDisabled: true, tooltip: { content: denialTooltipContent(h, "members:manage") } }

const memberRows = (h: H, model: Model, member: MemberRow, inputs: Inputs): ReadonlyArray<Html> => {
	const canEdit = canManage(model) && !member.isCurrentUser
	const pending =
		model.pendingRole?.memberId === member.id && model.pendingRole._tag !== "Applying"
			? model.pendingRole
			: null
	const columnCount = 4
	const menuId = `member-actions-${member.id}`
	const row = tableRow(
		h,
		[
			truncatedTableCell(h, [
				hstack(h, { gap: "3" }, [
					personAvatar(h, { name: member.name, imageUrl: member.imageUrl }),
					h.div(
						[h.Class("min-w-0")],
						[
							hstack(
								h,
								{
									align: "stretch",
									shrink: true,
									className: typographyClass({ size: "xs", weight: "medium" }),
								},
								[
									truncatedText(h, { text: member.name }),
									...(member.isCurrentUser
										? [
												h.span(
													[h.Class("ml-1 shrink-0 text-muted-foreground")],
													["(you)"],
												),
											]
										: []),
								],
							),
							truncatedText(h, {
								text: member.identifier,
								className: typographyClass({ size: "xs", tone: "muted" }),
							}),
							phoneDate(h, "Joined", member.createdAtMs, inputs.timeZone),
						],
					),
				]),
			]),
			roleCell(h, model, member, canEdit),
			tableCell(
				h,
				[
					timestamp(h, {
						value: member.createdAtMs,
						timeZone: inputs.timeZone,
						nowMs: inputs.nowMs,
						label: formatDateInTimezone(member.createdAtMs, { timeZone: inputs.timeZone }),
					}),
				],
				cn(typographyClass({ size: "xs", tone: "muted" }), COLUMN.date, dateAlign(true)),
			),
			// Shown to every viewer; Remove is locked with the reason for one who cannot manage members.
			tableCell(
				h,
				member.isCurrentUser
					? []
					: [
							rowActionsMenu(h, {
								slotId: menuId,
								model: model.rowMenus[menuId] ?? Menu.init(menuId),
								label: `Actions for ${member.name}`,
								entries: [
									{
										_tag: "Item",
										value: "remove",
										label: "Remove",
										icon: "TrashIcon",
										variant: "destructive",
										...lockedUnless(h, canEdit),
									},
								],
								toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
							}),
						],
			),
		],
		undefined,
		[h.Key(member.id)],
	)
	if (pending === null) return [row]
	const prompt =
		pending.ref._tag === "BuiltIn"
			? roleChangePrompt(member.name, pending.ref.clerkKey)
			: { question: `Give ${member.name} the ${pending.roleName} role?`, confirmLabel: "Change role" }
	return [
		row,
		tableRow(
			h,
			[
				tableCell(
					h,
					[
						hstack(
							h,
							{ gap: "4", align: "center", justify: "between", wrap: true, className: "pl-9" },
							[
								h.p(
									[
										h.Class(
											"flex min-w-0 flex-1 basis-64 items-start gap-2 text-xs text-foreground",
										),
									],
									[
										icon(h, "CircleInfoIcon", {
											className: "mt-0.5 size-3.5 shrink-0 text-muted-foreground",
										}),
										prompt.question,
									],
								),
								hstack(h, { gap: "1.5", className: "ml-auto shrink-0" }, [
									button(
										h,
										{
											variant: "ghost",
											size: "sm",
											isDisabled: pending._tag === "Saving",
											attributes: [h.OnClick(Message.ClickedCancelRole())],
										},
										["Cancel"],
									),
									button(
										h,
										{
											size: "sm",
											isLoading: pending._tag === "Saving",
											attributes: [h.OnClick(Message.ClickedConfirmRole())],
										},
										[prompt.confirmLabel],
									),
								]),
							],
						),
					],
					"whitespace-normal leading-normal",
					[h.Colspan(columnCount)],
				),
			],
			"border-l-2 border-l-primary bg-surface-sunken hover:bg-surface-strong active:bg-surface-strong",
			[h.Key(`${member.id}-confirm`)],
		),
	]
}

export const description = "Admins manage billing, keys and members."

/** The tab's primary action, drawn in the settings page header beside the `<h1>`. */
export const headerActions = Submodel.defineView<Model, Message, Readonly<{}>>((model, _inputs, h) =>
	gatedControl(h, model, "members:manage", (isDisabled) =>
		button(
			h,
			{ size: "sm", isDisabled, attributes: isDisabled ? [] : [h.OnClick(Message.ClickedInvite())] },
			[icon(h, "PlusIcon", { attributes: [h.DataAttribute("icon", "inline-start")] }), "Invite member"],
		),
	),
)

const membersSection = (h: H, model: Model, inputs: Inputs): Html => {
	const data = AsyncData.getOrElse(model.members, () => null)
	const rows = data?.rows ?? []
	// Only before the first answer: a loaded list, even an empty one, stays while it reads again.
	const isLoading = rows.length === 0 && AsyncData.isLoading(model.members)
	return settingsSection(
		h,
		{
			id: "settings-members",
			title: "Members",
			isLead: true,
			padded: false,
		},
		[
			table(h, { className: "table-fixed" }, [
				tableHeader(h, [
					tableRow(h, [
						tableHead(h, ["Member"]),
						roleHead(h, canManage(model)),
						tableHead(h, ["Joined"], cn(COLUMN.date, dateAlign(true))),
						tableHead(h, [], COLUMN.actions),
					]),
				]),
				tableBody(h, [
					...(isLoading ? Arr.map([0, 1, 2], (index) => skeletonRow(h, true, index)) : []),
					...Arr.flatMap(rows, (member) => memberRows(h, model, member, inputs)),
				]),
			]),
			...(data !== null && hasMore(data)
				? [loadMore(h, data.isFetchingMore, Message.ClickedLoadMoreMembers())]
				: []),
		],
	)
}

const invitationRow = (h: H, model: Model, invitation: InvitationRow, inputs: Inputs): Html => {
	const menuId = `invitation-actions-${invitation.id}`
	const isResending = model.resending.includes(invitation.id)
	return tableRow(
		h,
		[
			truncatedTableCell(h, [
				hstack(h, { gap: "3" }, [
					personAvatar(h, { name: invitation.email }),
					h.div(
						[h.Class("min-w-0")],
						[
							truncatedText(h, { text: invitation.email, className: "text-xs" }),
							phoneDate(h, "Invited", invitation.createdAtMs, inputs.timeZone),
						],
					),
				]),
			]),
			tableCell(h, [roleText(h, orgRoleLabel(invitation.role), canManage(model))]),
			tableCell(
				h,
				// The absolute date, as on Joined above; the age is in its hover card.
				[
					timestamp(h, {
						value: invitation.createdAtMs,
						timeZone: inputs.timeZone,
						nowMs: inputs.nowMs,
						label: formatDateInTimezone(invitation.createdAtMs, { timeZone: inputs.timeZone }),
					}),
				],
				cn(typographyClass({ size: "xs", tone: "muted" }), COLUMN.date, dateAlign(canManage(model))),
			),
			...(canManage(model)
				? [
						tableCell(h, [
							rowActionsMenu(h, {
								slotId: menuId,
								model: model.rowMenus[menuId] ?? Menu.init(menuId),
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
								toParentMessage: (message) => Message.GotRowMenuMessage({ menuId, message }),
							}),
						]),
					]
				: []),
		],
		undefined,
		[h.Key(invitation.id)],
	)
}

const invitationsSection = (h: H, model: Model, inputs: Inputs): ReadonlyArray<Html> => {
	const data = AsyncData.getOrElse(model.invitations, () => null)
	if (data === null || data.rows.length === 0) return []
	return [
		settingsSection(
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
				table(h, { className: "table-fixed" }, [
					tableHeader(h, [
						tableRow(h, [
							tableHead(h, ["Email"]),
							roleHead(h, canManage(model)),
							tableHead(h, ["Invited"], cn(COLUMN.date, dateAlign(canManage(model)))),
							...(canManage(model) ? [tableHead(h, [], COLUMN.actions)] : []),
						]),
					]),
					tableBody(
						h,
						Arr.map(data.rows, (invitation) => invitationRow(h, model, invitation, inputs)),
					),
				]),
				...(hasMore(data)
					? [loadMore(h, data.isFetchingMore, Message.ClickedLoadMoreInvitations())]
					: []),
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

const inviteDialog = (h: H, model: Model): Html => {
	const emailState = Field.stateOf(model.inviteEmail, false)
	const roleState: FieldState = { ...IDLE, isFilled: true }
	return formDialog(h, {
		slotId: "invite-member",
		model: model.inviteDialog,
		toParentMessage: (message) => Message.GotInviteDialogMessage({ message }),
		title: "Invite member",
		description: `Send an invitation to join ${model.orgName}.`,
		onSubmit: Message.SubmittedInvite(),
		submitLabel: "Send invitation",
		isPending: model.isInviting,
		isSubmitDisabled: Str.trim(model.inviteEmail.value).length === 0,
		fields: [
			field(h, { state: emailState }, [
				fieldLabel(h, { ids: EMAIL_IDS, state: emailState }, "Email address"),
				input(h, {
					ids: EMAIL_IDS,
					state: emailState,
					attributes: [
						h.Type("email"),
						h.Placeholder("colleague@example.com"),
						...Field.controlAttributes(h, model.inviteEmail, (message) =>
							Message.GotInviteEmailMessage({ message }),
						),
					],
				}),
			]),
			h.submodel({
				slotId: "invite-role",
				model: model.inviteRole,
				view: SelectView.view,
				toParentMessage: (message) => Message.GotInviteRoleMessage({ message }),
				viewInputs: {
					entries: INVITE_ROLE_ENTRIES,
					labelledBy: "invite-role-label",
					className: "w-full",
					renderValue: (value) => [orgRoleLabel(value)],
					toView: (parts) =>
						field(h, { state: roleState }, [
							fieldLabel(
								h,
								{
									ids: {
										control: "invite-role-trigger",
										label: "invite-role-label",
										error: "invite-role-error",
									},
									state: roleState,
								},
								"Role",
							),
							...parts,
						]),
				},
			}),
		],
	})
}

const dialogs = (h: H, model: Model): ReadonlyArray<Html> => [
	inviteDialog(h, model),
	confirmDialog(h, {
		slotId: "invitation-revoke",
		model: model.revokeDialog,
		toParentMessage: (message) => Message.GotRevokeDialogMessage({ message }),
		title: "Revoke invitation?",
		description: `The invitation to ${model.revoking?.email ?? ""} will stop working. You can invite them again later.`,
		confirmLabel: "Revoke invitation",
		isPending: model.isRevoking,
		onConfirm: Message.ClickedConfirmRevoke(),
	}),
	confirmDialog(h, {
		slotId: "member-remove",
		model: model.removeDialog,
		toParentMessage: (message) => Message.GotRemoveDialogMessage({ message }),
		title: "Remove member?",
		description: `${model.removing?.name ?? ""} will lose access to this organization immediately. You can invite them again later.`,
		confirmLabel: "Remove member",
		isPending: model.isRemoving,
		onConfirm: Message.ClickedConfirmRemove(),
	}),
]

const loadingSkeleton = (h: H): Html =>
	accountSectionSkeleton(h, [
		skeletonList(h, {
			rows: 3,
			gap: "3",
			renderRow: () =>
				hstack(h, { gap: "3" }, [
					skeleton(h, "size-8 rounded-full"),
					h.div([h.Class("space-y-1.5")], [skeleton(h, "h-3.5 w-32"), skeleton(h, "h-3 w-48")]),
				]),
		}),
	])

export const view = Submodel.defineView<Model, Message, Inputs>((model, inputs, h) => {
	if (model.hasOrganization === null) return loadingSkeleton(h)
	if (!model.hasOrganization)
		return noOrganization(h, "Select or create an organization to manage members.")
	return settingsSections(h, [
		...adminOnlyNotice(h, {
			isKnownMember: inputs.isKnownMember && !canManage(model),
			permission: "members:manage",
			adminName: model.adminName,
		}),
		membersSection(h, model, inputs),
		...invitationsSection(h, model, inputs),
		...dialogs(h, model),
	])
})
