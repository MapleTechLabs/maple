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
import { findRole, grantablePermissions, type RoleEntry } from "../../../../page/settings/roles/roles"
import { canSubmitCreate, isCreateOpen, NO_TEMPLATE, RolesTabMessage as Msg } from "./model"
import type { RolesCtx } from "./view"
import { RoleTextField } from "./view-parts"

type H = Html.H<Msg>

const DIALOG_ID = "role-create"
const TEMPLATE_ID = `${DIALOG_ID}-template`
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

const TemplateSelect = (h: H, template: string, entries: ReadonlyArray<RoleEntry>) => {
	const list = templateEntries(entries)
	return Select(h, {
		key: TEMPLATE_ID,
		props: { id: TEMPLATE_ID, value: template, entries: list },
		onEmit: { ChangedValue: ({ value }) => Msg.ChangedTemplate({ value }) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: list,
					labelledBy: `${TEMPLATE_ID}-label`,
					describedBy: `${TEMPLATE_ID}-detail`,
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

export const CreateRoleDialog = (h: H, ctx: RolesCtx, entries: ReadonlyArray<RoleEntry>) => {
	const { model } = ctx
	return FormDialog(h, {
		id: DIALOG_ID,
		open: isCreateOpen(model, ctx.props),
		onClose: Msg.ClosedCreate(),
		title: "Create role",
		description: "Choose its permissions next. Nobody holds it until you assign it on the Members page.",
		onSubmit: Msg.SubmittedCreate(),
		submitLabel: "Create and choose permissions",
		isPending: model.isCreating,
		isSubmitDisabled: !canSubmitCreate(model),
		fields: [
			RoleTextField(h, {
				id: `${DIALOG_ID}-name`,
				label: "Name",
				value: model.name,
				placeholder: "On-call responder",
				maxLength: Policy.CUSTOM_ROLE_NAME_MAX,
				isInvalid: model.createError !== null,
				onInput: (value) => Msg.ChangedName({ value }),
			}),
			RoleTextField(h, {
				id: `${DIALOG_ID}-description`,
				label: "Description (optional)",
				value: model.description,
				description: "Shown in the role picker.",
				maxLength: Policy.CUSTOM_ROLE_DESCRIPTION_MAX,
				onInput: (value) => Msg.ChangedDescription({ value }),
			}),
			VStack(h, { gap: "2" }).children(
				FieldGroupLabel(h).attr("id", `${TEMPLATE_ID}-label`).children("Start from"),
				TemplateSelect(h, model.template, entries),
				// Two lines held whatever the pick, so the dialog never resizes under the picker.
				h.div
					.attrs({ id: `${TEMPLATE_ID}-detail`, class: "min-h-8" })
					.children(
						Typography(h, { size: "xs", tone: "muted", className: "line-clamp-2" }).children(
							templateDetail(model.template, entries),
						),
					),
			),
			...(model.createError === null
				? []
				: [
						Alert(h, { variant: "crit", size: "sm" }).children(
							Icon(h, "CircleXmarkIcon"),
							AlertDescription(h).children(model.createError),
						),
					]),
		],
	})
}
