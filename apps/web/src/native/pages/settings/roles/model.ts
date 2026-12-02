// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Roles tab's props, Model, messages and events, and what its view and update derive. */
import type { RoleListResponse, RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	builtInEntries,
	findRole,
	grantablePermissions,
	isValidRoleDescription,
	isValidRoleName,
	type RoleEntry,
	roleEntries,
} from "../../../../page/settings/roles/roles"

export const RolesTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The create dialog, held open (empty) by the page header's button. */
	isCreateOpen: Schema.Boolean,
})
export type RolesTabProps = typeof RolesTabProps.Type

/** The template value for no role: built-in keys are names and custom keys ids, so none is "". */
export const NO_TEMPLATE = ""

/** The member role, where a deleted role's members move unless another is picked. */
export const DEFAULT_REASSIGN = "member"

export const RolesTabModel = Schema.Struct({
	/** A row's Duplicate holds the create dialog open; the header's button holds it through props. */
	isDuplicateOpen: Schema.Boolean,
	name: Schema.String,
	description: Schema.String,
	/** The role whose permissions the new one starts with: a role's key, or `NO_TEMPLATE`. */
	template: Schema.String,
	isCreating: Schema.Boolean,
	createError: Schema.NullOr(Schema.String),
	/** The custom role on the delete dialog. */
	deleting: Schema.NullOr(
		Schema.Struct({ id: Policy.CustomRoleId, name: Schema.String, memberCount: Schema.Number }),
	),
	isDeleteOpen: Schema.Boolean,
	/** Where the deleted role's members move, a role key. */
	reassignTo: Schema.String,
	isDeleting: Schema.Boolean,
})
export type RolesTabModel = typeof RolesTabModel.Type

export const ROLES_TAB_ENTRY: RolesTabModel = {
	isDuplicateOpen: false,
	name: "",
	description: "",
	template: NO_TEMPLATE,
	isCreating: false,
	createError: null,
	deleting: null,
	isDeleteOpen: false,
	reassignTo: DEFAULT_REASSIGN,
	isDeleting: false,
}

export const RolesTabMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedRetryHolders: {},
	PickedRowAction: { roleKey: Schema.String, value: Schema.String },
	ClosedCreate: {},
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ChangedTemplate: { value: Schema.String },
	SubmittedCreate: {},
	SucceededCreate: { key: Schema.String, name: Schema.String },
	FailedCreate: { error: Schema.String },
	ClosedDelete: {},
	ChangedReassign: { value: Schema.String },
	ClickedConfirmDelete: {},
	SucceededDelete: { name: Schema.String },
	FailedDelete: { name: Schema.String, error: Schema.String },
})
export type RolesTabMessage = typeof RolesTabMessage.Type

/** The create dialog closed: the page stops holding it open. */
export const RolesTabEvents = UiSchema.TaggedEnum({ ClosedCreate: {} })
export type RolesTabEvents = typeof RolesTabEvents.Type

/** The viewer may create, change and delete roles (`roles:manage`). */
export const canManageRoles = (props: Pick<RolesTabProps, "grants">): boolean =>
	Policy.can(props.grants, "roles:manage")

export type RolesQueries = Readonly<{
	list: AsyncResult.AsyncResult<RoleListResponse, LoadFailure>
	holders: AsyncResult.AsyncResult<RoleMembersResponse, LoadFailure>
}>

/** The roles as listed, or the built-in ones alone until the list answers. */
export const entriesOf = (queries: Pick<RolesQueries, "list">): ReadonlyArray<RoleEntry> =>
	AsyncResult.isSuccess(queries.list) ? roleEntries(queries.list.value) : builtInEntries

export const isCreateOpen = (model: RolesTabModel, props: RolesTabProps): boolean =>
	props.isCreateOpen || model.isDuplicateOpen

const COPY_SUFFIX = " copy"

/** "<name> copy", the name cut so the whole fits a role name. */
export const copyName = (name: string): string =>
	`${Str.trimEnd(Str.slice(0, Policy.CUSTOM_ROLE_NAME_MAX - COPY_SUFFIX.length)(name))}${COPY_SUFFIX}`

/** The permissions the new role starts with: those the template holds that a custom role may. */
export const startingPermissions = (
	model: Pick<RolesTabModel, "template">,
	entries: ReadonlyArray<RoleEntry>,
): ReadonlyArray<Policy.Permission> =>
	Option.match(findRole(entries, model.template), {
		onNone: () => [],
		onSome: (role) => grantablePermissions(role.permissions),
	})

/** The namespaces the new role starts limited to: the template's, so a copy of a limited role stays limited. */
export const startingNamespaces = (
	model: Pick<RolesTabModel, "template">,
	entries: ReadonlyArray<RoleEntry>,
): ReadonlyArray<string> =>
	Option.match(findRole(entries, model.template), { onNone: () => [], onSome: (role) => role.namespaces })

export const canSubmitCreate = (model: Pick<RolesTabModel, "name" | "description">): boolean =>
	isValidRoleName(model.name) && isValidRoleDescription(model.description)

/**
 * The roles a deleted role's members may move to: every other one but Admin, which would promote
 * them all at once; making someone an admin is the Members page's confirmed step.
 */
export const reassignOptions = (model: Pick<RolesTabModel, "deleting">, entries: ReadonlyArray<RoleEntry>) =>
	Arr.filter(entries, (role) => role.key !== model.deleting?.id && role.key !== "admin")
