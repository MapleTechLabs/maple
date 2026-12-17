// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The role editor's permission rows and groups, each marked against the compared role. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { CollapsibleView } from "@maple/views/kit/Collapsible"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Label } from "@maple/views/kit/Label"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import { ExpandChevron } from "../../../kit/AuditMarks"
import { isSensitive, isTickable, type RoleEntry } from "../roles/roles"
import { type Ctx, currentDraft, isEditable, requiredBy } from "./derive"
import { type PermissionFilter, RoleEditorMessage as Msg } from "./model"

type H = Html.H<Msg>

/** The permissions a role's page lists: all of them for a built-in role, the grantable ones for a custom role. */
export const listable = (role: RoleEntry): ReadonlyArray<Policy.Permission> =>
	Arr.filter(Policy.allPermissions, (permission) =>
		role.isBuiltIn ? permission !== Policy.SCOPED_READ : isTickable(permission),
	)

const matchesFilter = (ctx: Ctx, permission: Policy.Permission): boolean => {
	const query = Str.toLowerCase(Str.trim(ctx.model.filter))
	const spec = Policy.permissions[permission]
	const matchesQuery =
		query === "" ||
		Arr.some([spec.label, permission, spec.description], (text) =>
			Str.includes(query)(Str.toLowerCase(text)),
		)
	const matchesShow = {
		all: true,
		granted: currentDraft(ctx).permissions.includes(permission),
		sensitive: isSensitive(permission),
	} satisfies Record<PermissionFilter, boolean>
	return matchesQuery && matchesShow[ctx.model.show]
}

/** How this role differs from the compared one on a permission: only a difference is marked. */
type CompareDiff = "added" | "removed" | "same"

const diffOf = (
	held: ReadonlyArray<Policy.Permission>,
	permission: Policy.Permission,
	compared: RoleEntry,
): CompareDiff => {
	const here = held.includes(permission)
	const there = compared.permissions.includes(permission)
	return here === there ? "same" : here ? "added" : "removed"
}

export const COMPARE_COLUMN = "w-24 shrink-0"

const SrOnly = (h: H, text: string) => h.span.class("sr-only").children(text)

const CompareCell = (
	h: H,
	held: ReadonlyArray<Policy.Permission>,
	permission: Policy.Permission,
	compared: Option.Option<RoleEntry>,
) =>
	HStack(h, { as: "span", justify: "center", className: COMPARE_COLUMN }).children(
		Option.match(compared, {
			onNone: () => [],
			onSome: (role) => {
				const diff = diffOf(held, permission, role)
				return diff === "same"
					? [
							SrOnly(
								h,
								held.includes(permission)
									? `${role.name} has it too`
									: `${role.name} doesn't have it either`,
							),
						]
					: [
							Badge(h, { variant: diff === "added" ? "ok" : "crit", size: "xs" }).children(
								diff === "added" ? "Added" : "Removed",
							),
							SrOnly(
								h,
								diff === "added" ? `, ${role.name} doesn't have it` : `, ${role.name} has it`,
							),
						]
			},
		}),
	)

/** "+3 added, 1 removed" against the compared role, or that they match. */
export const compareSummary = (ctx: Ctx, role: RoleEntry, compared: RoleEntry): string => {
	const held = currentDraft(ctx).permissions
	const diffs = Arr.map(listable(role), (permission) => diffOf(held, permission, compared))
	const added = Arr.filter(diffs, (diff) => diff === "added").length
	const removed = Arr.filter(diffs, (diff) => diff === "removed").length
	if (added === 0 && removed === 0) return "Same permissions"
	return Arr.join(
		[...(added > 0 ? [`${added} added`] : []), ...(removed > 0 ? [`${removed} removed`] : [])],
		", ",
	)
}

/** "Required by Run raw SQL", or "… and 3 more" when several ticked permissions need it. */
const requiredNote = (needers: ReadonlyArray<Policy.Permission>): string => {
	const [first, ...rest] = Arr.map(needers, (needer) => Policy.permissions[needer].label)
	return rest.length === 0 ? `Required by ${first}` : `Required by ${first} and ${rest.length} more`
}

/** Why a limited role cannot hold `permission`, for the row's badge. */
const limitNote = (permission: Policy.Permission): string =>
	permission === "telemetry:read" ? "Replaced by the namespace limit" : "Needs every namespace"

/** Whether the draft's namespace limit rules `permission` out. */
const isRuledOut = (ctx: Ctx, permission: Policy.Permission): boolean =>
	currentDraft(ctx).isLimited && !Policy.holdableWhenScoped(permission)

/** The row's text: label, code and badges on one line, the description under it. */
const PermissionText = (
	h: H,
	permission: Policy.Permission,
	needers: ReadonlyArray<Policy.Permission>,
	isRuledOutByLimit: boolean,
) => {
	const spec = Policy.permissions[permission]
	return VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
		// The requirement note sits on the title line, so ticking a permission never moves the rows below.
		HStack(h, { gap: "2", wrap: true, as: "span" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(spec.label),
			Typography(h, { size: "xs", tone: "faint", mono: true }).children(permission),
			isSensitive(permission) && Badge(h, { variant: "warn", size: "xs" }).children("Sensitive"),
			needers.length > 0 && Badge(h, { variant: "meta", size: "xs" }).children(requiredNote(needers)),
			isRuledOutByLimit && Badge(h, { variant: "meta", size: "xs" }).children(limitNote(permission)),
		),
		Typography(h, { size: "xs", tone: "muted" }).children(spec.description),
	)
}

/** A read-only row's mark: a plain check or a dash, so nothing reads as a control. */
const GrantMark = (h: H, isGranted: boolean) =>
	HStack(h, { as: "span", justify: "center", className: "mt-0.5 size-4 shrink-0" }).children(
		isGranted
			? Icon(h, "CheckIcon", { size: 14, className: "text-foreground" })
			: Icon(h, "MinusIcon", { size: 14, className: "text-foreground-faint" }),
		SrOnly(h, isGranted ? "Granted" : "Not granted"),
	)

const ROW = { align: "start", gap: "3", className: "px-3 py-3" } as const

const PermissionRow = (h: H, ctx: Ctx, permission: Policy.Permission, compared: Option.Option<RoleEntry>) => {
	const held = currentDraft(ctx).permissions
	const isChecked = held.includes(permission)
	if (!isEditable(ctx))
		return HStack(h, ROW)
			.key(permission)
			.children(
				GrantMark(h, isChecked),
				PermissionText(h, permission, [], isRuledOut(ctx, permission)),
				CompareCell(h, held, permission, compared),
			)
	const needers = requiredBy(held, permission)
	const inputId = `role-permission-${Str.replaceAll(":", "-")(permission)}`
	return Label(h, {
		className: cn(hstackClass(ROW), "font-normal hover:bg-surface-sunken active:bg-surface-sunken"),
	})
		.key(permission)
		.attr("id", labelId(inputId))
		.children(
			Checkbox(h, {
				id: `${inputId}-root`,
				inputId,
				isChecked,
				onToggle: Msg.ToggledPermission({ permission }),
				isDisabled: needers.length > 0 || isRuledOut(ctx, permission),
				className: "mt-0.5",
			}),
			PermissionText(h, permission, needers, isRuledOut(ctx, permission)),
			CompareCell(h, held, permission, compared),
		)
}

export const GroupPanel = (
	h: H,
	ctx: Ctx,
	role: RoleEntry,
	group: (typeof Policy.permissionGroups)[number],
	compared: Option.Option<RoleEntry>,
) => {
	const inGroup = Arr.filter(
		listable(role),
		(permission) => Policy.permissions[permission].group === group.id,
	)
	const shown = Arr.filter(inGroup, (permission) => matchesFilter(ctx, permission))
	if (shown.length === 0) return []
	const held = currentDraft(ctx).permissions
	const granted = Arr.filter(inGroup, (permission) => held.includes(permission)).length
	const isOpen = !ctx.model.collapsedGroups.includes(group.id)
	return [
		CollapsibleView(
			h,
			{
				isOpen,
				onToggle: Msg.ToggledGroup({ group: group.id }),
				panelId: `role-group-${group.id}`,
				triggerClassName:
					"flex w-full items-center gap-3 bg-surface-faint px-3 py-2 text-left hover:bg-surface-sunken active:bg-surface-sunken",
				trigger: [
					// A 16px slot, the checkbox's width, so the group name lines up with the permission names.
					HStack(h, { as: "span", justify: "center", className: "size-4 shrink-0" }).children(
						ExpandChevron(h, isOpen),
					),
					Typography(h, { size: "sm", weight: "medium", className: "grow" }).children(group.label),
					Typography(h, { size: "xs", tone: "muted", numeric: true }).children(
						`${granted} of ${inGroup.length}`,
					),
					Typography(h, {
						size: "xs",
						tone: "muted",
						className: cn(COMPARE_COLUMN, "text-center"),
						truncate: true,
					}).children(
						Option.match(compared, { onNone: () => "", onSome: (entry) => `vs ${entry.name}` }),
					),
				],
			},
			[
				DividedList(h, { as: "div", bordered: false, className: "border-t" }).children(
					Arr.map(shown, (permission) => PermissionRow(h, ctx, permission, compared)),
				),
			],
		)
			.key(group.id)
			.class("overflow-hidden rounded-lg border"),
	]
}
