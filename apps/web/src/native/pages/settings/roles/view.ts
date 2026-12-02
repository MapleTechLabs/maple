// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Roles tab's view: every role, built-in first, with what each holds and who holds it. */
import type { Html } from "@effect/ui/html"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FieldGroupLabel } from "@maple/views/kit/Field"
import type { MenuEntry, MenuItemEntry } from "@maple/views/kit/MenuView"
import { PersonAvatarStack } from "@maple/views/kit/PersonAvatar"
import { DividedList } from "@maple/views/kit/Rule"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	ROW_LINK_LIFT,
	RowNameLink,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { docsUrl } from "../../../../page/kit/docs"
import { denialReason } from "../../../../page/kit/session-grants"
import {
	findRole,
	memberCountLabel,
	type RoleEntry,
	roleHref,
	tickedPermissions,
} from "../../../../page/settings/roles/roles"
import { SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { CreateRoleDialog } from "./create-view"
import {
	canManageRoles,
	entriesOf,
	reassignOptions,
	type RolesQueries,
	RolesTabMessage as Msg,
	type RolesTabModel,
	type RolesTabProps,
} from "./model"
import { HolderLabel, NamespaceLimitBadge, PermissionMeter, RoleTypeBadge } from "./view-parts"

type H = Html.H<Msg>

const loadFailureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: null
export type RolesCtx = Readonly<{ model: RolesTabModel; props: RolesTabProps; queries: RolesQueries }>

/** The page header's description of the tab, with the docs link. */
export const RolesDescription = <M>(h: Html.H<M>) =>
	h.span.children(
		"A role is a set of permissions that decides what a member can see and change. Each member holds one. ",
		TextLink(h, { href: docsUrl("roles") })
			.attrs({ target: "_blank", rel: "noopener noreferrer" })
			.children("Learn more"),
	)

// Below `sm` the type and permissions columns give their width to the role's name.
const COLUMN = {
	type: "w-28 max-sm:hidden",
	members: "w-32",
	permissions: "w-40 max-sm:hidden",
	actions: "w-12",
} as const

const lockedUnless = (isAllowed: boolean): Pick<MenuItemEntry<Msg>, "isDisabled" | "tooltip"> =>
	isAllowed ? {} : { isDisabled: true, tooltip: { content: [denialReason("roles:manage")] } }

const rowEntries = (props: RolesTabProps, role: RoleEntry): ReadonlyArray<MenuEntry<Msg>> => {
	const canManage = canManageRoles(props)
	const duplicate: MenuEntry<Msg> = {
		_tag: "Item",
		value: "duplicate",
		label: "Duplicate",
		icon: "CopyIcon",
		...lockedUnless(canManage),
	}
	return role.isBuiltIn
		? [{ _tag: "Item", value: "view", label: "View", icon: "EyeIcon" }, duplicate]
		: [
				canManage
					? { _tag: "Item", value: "edit", label: "Edit", icon: "PencilIcon" }
					: { _tag: "Item", value: "view", label: "View", icon: "EyeIcon" },
				duplicate,
				{
					_tag: "Item",
					value: "delete",
					label: "Delete",
					icon: "TrashIcon",
					variant: "destructive",
					...lockedUnless(canManage),
				},
			]
}

/** Who holds the role: their avatars, each naming them on hover, then "+N"; "None" when nobody does. */
const HoldersCell = (h: H, role: RoleEntry) =>
	role.memberCount === 0
		? Typography(h, { size: "xs", tone: "muted" }).children("None")
		: h.span.class(ROW_LINK_LIFT).children(
				PersonAvatarStack(h, {
					label: `${memberCountLabel(role.memberCount)} ${role.memberCount === 1 ? "holds" : "hold"} ${role.name}`,
					total: role.memberCount,
					people: Arr.map(role.holders, (holder) => ({
						name: holder.name ?? holder.identifier,
						imageUrl: holder.imageUrl ?? undefined,
						detail: holder.identifier,
					})),
				}),
			)

const RoleRow = (h: H, props: RolesTabProps, role: RoleEntry) =>
	TableRow(h, "hover:bg-surface-sunken active:bg-surface-sunken")
		.key(role.key)
		.children(
			TruncatedTableCell(h).children(
				VStack(h, { gap: "0.5", shrink: true }).children(
					HStack(h, { gap: "2", shrink: true }).children(
						RowNameLink(h, { href: roleHref(role.key), name: role.name }),
						NamespaceLimitBadge(h, role),
					),
					Typography(h, { size: "xs", tone: "muted", truncate: true }).children(role.description),
				),
			),
			TableCell(h, COLUMN.type).children(RoleTypeBadge(h, role.isBuiltIn)),
			TableCell(h, COLUMN.members).children(HoldersCell(h, role)),
			TableCell(h, COLUMN.permissions).children(
				PermissionMeter(h, tickedPermissions(role.permissions).length),
			),
			TableCell(h).children(
				h.span.class(ROW_LINK_LIFT).children(
					RowActionsMenu(h, {
						key: `role-actions-${role.key}`,
						id: `role-actions-${role.key}`,
						label: `Actions for ${role.name}`,
						entries: rowEntries(props, role),
						onEmit: (event) =>
							Msg.PickedRowAction({
								roleKey: role.key,
								value: event._tag === "SelectedItem" ? event.value : "",
							}),
					}),
				),
			),
		)

const SkeletonRow = (h: H, index: number) =>
	TableRow(h)
		.key(`skeleton-${index}`)
		.children(
			TableCell(h).children(
				VStack(h, { gap: "1.5" }).children(
					Skeleton(h, { className: "h-3.5 w-28" }),
					Skeleton(h, { className: "h-3 w-56" }),
				),
			),
			TableCell(h, COLUMN.type).children(Skeleton(h, { className: "h-4 w-16" })),
			TableCell(h).children(Skeleton(h, { className: "h-3 w-6" })),
			TableCell(h, COLUMN.permissions).children(Skeleton(h, { className: "h-3 w-28" })),
			TableCell(h),
		)

const RolesSection = (h: H, ctx: RolesCtx, entries: ReadonlyArray<RoleEntry>) => {
	const listFailure = loadFailureOf(ctx.queries.list)
	return SettingsSection(
		h,
		{ id: "settings-roles", title: "Roles", isLead: true, padded: false },
		listFailure !== null
			? [
					ErrorState(h, {
						variant: "row",
						failure: listFailure,
						title: "Couldn't load roles",
						onRetry: Msg.ClickedRetry(),
					}),
				]
			: [
					Table(h, { className: "table-fixed", ariaLabel: "Roles" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Role"]),
								TableHead(h, ["Type"], COLUMN.type),
								TableHead(h, ["Members"], COLUMN.members),
								TableHead(h, ["Permissions"], COLUMN.permissions),
								TableHead(h, [], COLUMN.actions),
							),
						),
						TableBody(h).children(
							AsyncResult.isSuccess(ctx.queries.list)
								? Arr.map(entries, (role) => RoleRow(h, ctx.props, role))
								: Arr.map([0, 1, 2, 3], (index) => SkeletonRow(h, index)),
						),
					),
				],
	)
}

const AffectedMembers = (h: H, holders: RolesQueries["holders"]) => {
	const failure = loadFailureOf(holders)
	return AsyncResult.isSuccess(holders)
		? DividedList(h, { as: "ul", bordered: true, className: "max-h-48 overflow-y-auto" }).children(
				Arr.map(holders.value.members, (member) =>
					h.li.key(member.userId).class("px-3 py-2").children(HolderLabel(h, member)),
				),
			)
		: failure !== null
			? ErrorState(h, {
					failure,
					title: "Couldn't load who holds it",
					variant: "quiet",
					onRetry: Msg.ClickedRetryHolders(),
				})
			: Skeleton(h, { className: "h-9 w-full" })
}

const ReassignControls = (h: H, ctx: RolesCtx, entries: ReadonlyArray<RoleEntry>, count: number) => {
	const options: ReadonlyArray<SelectEntry> = Arr.map(reassignOptions(ctx.model, entries), (role) => ({
		_tag: "Item",
		item: { value: role.key, label: role.name },
	}))
	return VStack(h, { gap: "4" }).children(
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
			`${memberCountLabel(count)} ${count === 1 ? "holds" : "hold"} it. Choose the role they move to.`,
		),
		VStack(h, { gap: "1.5" }).children(
			FieldGroupLabel(h).attr("id", "role-reassign-label").children("Move members to"),
			Select(h, {
				key: "role-reassign",
				props: { id: "role-reassign", value: ctx.model.reassignTo, entries: options },
				onEmit: { ChangedValue: ({ value }) => Msg.ChangedReassign({ value }) },
				view: (select) =>
					h.div.class("contents").children(
						SelectView(h, select, {
							entries: options,
							labelledBy: "role-reassign-label",
							className: "w-full",
							renderValue: (value) => [
								Option.match(findRole(entries, value), {
									onNone: () => value,
									onSome: (role) => role.name,
								}),
							],
						}),
					),
			}),
		),
		VStack(h, { gap: "1.5" }).children(
			FieldGroupLabel(h).children("Who moves"),
			AffectedMembers(h, ctx.queries.holders),
		),
	)
}

const DeleteDialog = (h: H, ctx: RolesCtx, entries: ReadonlyArray<RoleEntry>) => {
	const deleting = ctx.model.deleting
	const count = deleting?.memberCount ?? 0
	return ConfirmDialog(h, {
		id: "role-delete",
		open: ctx.model.isDeleteOpen,
		onClose: Msg.ClosedDelete(),
		title: `Delete ${deleting?.name ?? "role"}?`,
		description:
			count === 0
				? "Nobody holds it. This can't be undone."
				: "Its members keep working on the role you pick.",
		children: count === 0 ? [] : [ReassignControls(h, ctx, entries, count)],
		confirmLabel: "Delete role",
		tone: "destructive",
		isPending: ctx.model.isDeleting,
		onConfirm: Msg.ClickedConfirmDelete(),
	})
}

export const rolesTabView = (h: H, ctx: RolesCtx) => {
	const entries = entriesOf(ctx.queries)
	return SettingsSections(h, [
		RolesSection(h, ctx, entries),
		CreateRoleDialog(h, ctx, entries),
		DeleteDialog(h, ctx, entries),
	])
}
