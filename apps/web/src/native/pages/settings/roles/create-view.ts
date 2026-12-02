// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The create-role dialog: a name, a description, and the role it starts from. */
import type { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { FieldGroupLabel } from "@maple/views/kit/Field"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { findRole, grantablePermissions, type RoleEntry } from "./roles"
import { canSubmitCreate, isCreateOpen, NO_TEMPLATE, RolesTabMessage as Msg } from "./model"
import type { RolesCtx } from "./view"
import { RoleTextField } from "./view-parts"

type H = Html.H<Msg>

const DIALOG_ID = "role-create"
const NO_TEMPLATE_LABEL = "No role"

const permissionCount = (role: RoleEntry): string => {
	const count = grantablePermissions(role.permissions).length
	return `${count} ${count === 1 ? "permission" : "permissions"}`
}

/** What the picked template gives the new role, under the picker. */
const templateDetail = (template: string, entries: ReadonlyArray<RoleEntry>): string =>
	Option.match(findRole(entries, template), {
		onNone: () => "Starts with no permissions.",
		onSome: (role) =>
			role.description === ""
				? `${permissionCount(role)}.`
				: `${permissionCount(role)}. ${role.description}`,
	})

const roleOptions = (entries: ReadonlyArray<RoleEntry>) =>
	Arr.map(entries, (role) => ({ value: role.key, label: role.name }))

const templateEntries = (entries: ReadonlyArray<RoleEntry>): ReadonlyArray<SelectEntry> => {
	const custom = Arr.filter(entries, (entry) => !entry.isBuiltIn)
	return [
		{ _tag: "Item", item: { value: NO_TEMPLATE, label: NO_TEMPLATE_LABEL } },
		{ _tag: "Separator" },
		{
			_tag: "Group",
			label: "Built-in roles",
			items: roleOptions(Arr.filter(entries, (entry) => entry.isBuiltIn)),
		},
		...(custom.length === 0
			? []
			: [{ _tag: "Group" as const, label: "Custom roles", items: roleOptions(custom) }]),
	]
}

/** The dialog's draft and where its changes go: the Roles tab's create and the role editor's duplicate. */
export type RoleCreateDialogOptions<M> = Readonly<{
	/** `role-create` on the Roles tab, `role-duplicate` in the role editor. */
	id: string
	isOpen: boolean
	name: string
	description: string
	template: string
	isCreating: boolean
	error: string | null
	entries: ReadonlyArray<RoleEntry>
	onClose: M
	onName: (value: string) => M
	onDescription: (value: string) => M
	onTemplate: (value: string) => M
	onSubmit: M
}>

const TemplateSelect = <M>(h: Html.H<M>, options: RoleCreateDialogOptions<M>) => {
	const templateId = `${options.id}-template`
	const { entries } = options
	const list = templateEntries(entries)
	return Select(h, {
		key: templateId,
		props: { id: templateId, value: options.template, entries: list },
		onEmit: { ChangedValue: ({ value }) => options.onTemplate(value) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: list,
					labelledBy: `${templateId}-label`,
					describedBy: `${templateId}-detail`,
					className: "w-full",
					renderValue: (value) => [
						Option.match(findRole(entries, value), {
							onNone: () => NO_TEMPLATE_LABEL,
							onSome: (role) => role.name,
						}),
					],
				}),
			),
	})
}

/** The create-role dialog: a name, a description, and the role it starts from. */
export const RoleCreateDialog = <M>(h: Html.H<M>, options: RoleCreateDialogOptions<M>) => {
	const templateId = `${options.id}-template`
	return FormDialog(h, {
		id: options.id,
		open: options.isOpen,
		onClose: options.onClose,
		title: "Create role",
		description: "Choose its permissions next. Nobody holds it until you assign it on the Members page.",
		onSubmit: options.onSubmit,
		submitLabel: "Create and choose permissions",
		isPending: options.isCreating,
		isSubmitDisabled: !canSubmitCreate(options),
		fields: [
			RoleTextField(h, {
				id: `${options.id}-name`,
				label: "Name",
				value: options.name,
				placeholder: "On-call responder",
				maxLength: Policy.CUSTOM_ROLE_NAME_MAX,
				isInvalid: options.error !== null,
				onInput: options.onName,
			}),
			RoleTextField(h, {
				id: `${options.id}-description`,
				label: "Description (optional)",
				value: options.description,
				description: "Shown in the role picker.",
				maxLength: Policy.CUSTOM_ROLE_DESCRIPTION_MAX,
				onInput: options.onDescription,
			}),
			VStack(h, { gap: "2" }).children(
				FieldGroupLabel(h).attr("id", `${templateId}-label`).children("Start from"),
				TemplateSelect(h, options),
				// Two lines held whatever the pick, so the dialog never resizes under the picker.
				h.div
					.attrs({ id: `${templateId}-detail`, class: "min-h-8" })
					.children(
						Typography(h, { size: "xs", tone: "muted", className: "line-clamp-2" }).children(
							templateDetail(options.template, options.entries),
						),
					),
			),
			...(options.error === null
				? []
				: [
						Alert(h, { variant: "crit", size: "sm" }).children(
							Icon(h, "CircleXmarkIcon"),
							AlertDescription(h).children(options.error),
						),
					]),
		],
	})
}

export const CreateRoleDialog = (h: H, ctx: RolesCtx, entries: ReadonlyArray<RoleEntry>) => {
	const { model } = ctx
	return RoleCreateDialog(h, {
		id: DIALOG_ID,
		isOpen: isCreateOpen(model, ctx.props),
		name: model.name,
		description: model.description,
		template: model.template,
		isCreating: model.isCreating,
		error: model.createError,
		entries,
		onClose: Msg.ClosedCreate(),
		onName: (value) => Msg.ChangedName({ value }),
		onDescription: (value) => Msg.ChangedDescription({ value }),
		onTemplate: (value) => Msg.ChangedTemplate({ value }),
		onSubmit: Msg.SubmittedCreate(),
	})
}
