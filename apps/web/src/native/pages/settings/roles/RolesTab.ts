// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Roles tab: every role, built-in first, with the create (and duplicate) and delete dialogs. */
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import { Option, String as Str } from "effect"
import { findRole, type RoleEntry, roleHref } from "../../../../page/settings/roles/roles"
import { Navigate, ShowToast } from "../../../app-requests"
import { ListOrgRoles, ListRoleHolders } from "../../../queries/settings-roles"
import { CreateRole, DeleteRole, RetryRoles } from "./commands"
import {
	canManageRoles,
	canSubmitCreate,
	copyName,
	DEFAULT_REASSIGN,
	entriesOf,
	NO_TEMPLATE,
	ROLES_TAB_ENTRY,
	RolesTabEvents,
	RolesTabMessage,
	RolesTabModel,
	RolesTabProps,
	startingNamespaces,
	startingPermissions,
} from "./model"
import { rolesTabView } from "./view"

export const RolesTabDef = Html.component({
	name: "RolesTab",
	props: RolesTabProps,
	model: RolesTabModel,
	message: RolesTabMessage,
	events: RolesTabEvents,
	queries: {
		list: { query: ListOrgRoles, args: ({ props }) => ({ orgId: props.orgId }) },
		// Read when the delete dialog opens on a role someone holds.
		holders: {
			query: ListRoleHolders,
			args: ({ model }) =>
				model.isDeleteOpen && model.deleting !== null && model.deleting.memberCount > 0
					? { roleId: model.deleting.id }
					: undefined,
		},
	},
})

type RolesTabImpl = Parameters<typeof RolesTabDef.make>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

/** The create dialog's draft, empty: how the header's button finds it, and how closing leaves it. */
const EMPTY_DRAFT = { name: "", description: "", template: NO_TEMPLATE, isCreating: false, createError: null }

/** The draft a row's Duplicate opens: a copy of the role, starting from it. */
const duplicateOf = (role: RoleEntry) => ({
	...EMPTY_DRAFT,
	isDuplicateOpen: true,
	name: copyName(role.name),
	description: Str.slice(0, Policy.CUSTOM_ROLE_DESCRIPTION_MAX)(role.description),
	template: role.key,
})

/** The role the deleted one's members move to, when anyone holds it. */
const reassignRef = (model: RolesTabModel, entries: ReadonlyArray<RoleEntry>) =>
	model.deleting === null || model.deleting.memberCount === 0
		? null
		: Option.getOrNull(Option.map(findRole(entries, model.reassignTo), (role) => role.ref))

const update: RolesTabImpl["update"] = {
	ClickedRetry: ($) => $.run(RetryRoles.make({})),
	ClickedRetryHolders: ($) => $.run(RetryRoles.make({})),
	PickedRowAction: ($, { roleKey, value }) =>
		Option.match(findRole(entriesOf($.queries), roleKey), {
			onNone: () => $.model,
			onSome: (role) => {
				const canManage = canManageRoles($.props)
				switch (value) {
					case "duplicate":
						return canManage ? $.evolve(duplicateOf(role)) : $.model
					case "delete":
						return !canManage || role.ref._tag !== "Custom"
							? $.model
							: $.evolve({
									deleting: {
										id: role.ref.id,
										name: role.name,
										memberCount: role.memberCount,
									},
									isDeleteOpen: true,
									reassignTo: DEFAULT_REASSIGN,
								})
					default:
						return $.run(Navigate.make({ url: roleHref(role.key), isReplace: false }))
				}
			},
		}),
	// Held open while the role is being created, so its answer lands in the dialog that sent it.
	ClosedCreate: ($) =>
		$.model.isCreating
			? $.model
			: $.evolve({ ...EMPTY_DRAFT, isDuplicateOpen: false }).emit(RolesTabEvents.ClosedCreate()),
	ChangedName: ($, { value }) => $.evolve({ name: value, createError: null }),
	ChangedDescription: ($, { value }) => $.evolve({ description: value }),
	ChangedTemplate: ($, { value }) => $.evolve({ template: value }),
	SubmittedCreate: ($) => {
		const entries = entriesOf($.queries)
		return $.model.isCreating || !canSubmitCreate($.model) || !canManageRoles($.props)
			? $.model
			: $.evolve({ isCreating: true, createError: null }).run(
					CreateRole.make({
						name: Str.trim($.model.name),
						description: Str.trim($.model.description),
						permissions: startingPermissions($.model, entries),
						namespaces: startingNamespaces($.model, entries),
					}),
				)
	},
	// Created, the role opens in its editor to choose its permissions.
	SucceededCreate: ($, { key, name }) =>
		$.evolve({ ...EMPTY_DRAFT, isDuplicateOpen: false })
			.emit(RolesTabEvents.ClosedCreate())
			.run(
				Navigate.make({
					url: roleHref(key),
					isReplace: false,
					toast: { type: "success", title: `${name} created`, description: "" },
				}),
			),
	FailedCreate: ($, { error }) => $.evolve({ isCreating: false, createError: error }),
	ClosedDelete: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false })),
	ChangedReassign: ($, { value }) => $.evolve({ reassignTo: value }),
	ClickedConfirmDelete: ($) => {
		const deleting = $.model.deleting
		return deleting === null || $.model.isDeleting || !canManageRoles($.props)
			? $.model
			: $.evolve({ isDeleting: true }).run(
					DeleteRole.make({
						roleId: deleting.id,
						name: deleting.name,
						reassignTo: reassignRef($.model, entriesOf($.queries)),
					}),
				)
	},
	SucceededDelete: ($, { name }) =>
		$.evolve({ isDeleting: false, isDeleteOpen: false, deleting: null }).run(
			toast("success", `${name} deleted`),
		),
	// The dialog stays open with its role so the admin can try again.
	FailedDelete: ($, { name, error }) =>
		$.evolve({ isDeleting: false }).run(toast("error", `Couldn't delete ${name}`, error)),
}

const view: RolesTabImpl["view"] = (h, model) =>
	rolesTabView(h, { model, props: h.props, queries: h.queries })

export const RolesTab = RolesTabDef.make({ init: () => ROLES_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededRolesTab = (seed: Partial<RolesTabModel>) =>
	RolesTabDef.make({ init: () => ({ ...ROLES_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const rolesTabLayers = [
	ListOrgRoles.layer,
	ListRoleHolders.layer,
	CreateRole.layer,
	DeleteRole.layer,
	RetryRoles.layer,
] as const
