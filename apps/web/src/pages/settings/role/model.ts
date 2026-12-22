/** The role editor's props, Model, messages, and the drafts as they derive from the role. */
import { CustomRoleResponse, RoleListResponse, type RoleMembersResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { nativePageProps } from "../../../context"
import { builtInEntries, RoleDraft, type RoleEntry, roleEntries } from "../roles/roles"
import { NO_TEMPLATE } from "../roles/model"

// `/settings/roles/:roleId`: one role's name, description, permissions and holders. A custom role
// is edited in drafts until Save; a built-in role opens read-only.

export const RoleEditorProps = nativePageProps({ roleId: Schema.String })
export type RoleEditorProps = typeof RoleEditorProps.Type

/** Which permissions the list shows: all, the ones the draft holds, or the sensitive ones. */
export const PermissionFilter = Schema.Literals(["all", "granted", "sensitive"])
export type PermissionFilter = typeof PermissionFilter.Type

export const EditorTab = Schema.Literals(["permissions", "members"])
export type EditorTab = typeof EditorTab.Type

export const TABS: ReadonlyArray<EditorTab> = ["permissions", "members"]

/** The role as edited: name, description, permissions and namespace limit. */
export const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	permissions: Schema.Array(Policy.PermissionName),
	/** Draft permissions ticked only because another ticked permission implies them. */
	autoTicked: Schema.Array(Policy.PermissionName),
	/** Whether the draft limits the role to namespaces; `namespaces` are the ones it names. */
	isLimited: Schema.Boolean,
	namespaces: Schema.Array(Schema.String),
	/**
	 * What turning the limit on unticked, and which of those ticks were only implied, so turning it
	 * off again puts both back. `null` when the limit was not turned on in this draft.
	 */
	setAside: Schema.NullOr(
		Schema.Struct({
			permissions: Schema.Array(Policy.PermissionName),
			autoTicked: Schema.Array(Policy.PermissionName),
		}),
	),
})
export type Draft = typeof Draft.Type

/** The duplicate dialog's draft (a built-in role's "Duplicate to customize"). */
export const CreateDraft = Schema.Struct({
	isOpen: Schema.Boolean,
	name: Schema.String,
	description: Schema.String,
	template: Schema.String,
	isCreating: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
})
export type CreateDraft = typeof CreateDraft.Type

export const RoleEditorModel = Schema.Struct({
	/** The drafts once edited; until then they read from the role. */
	draft: Schema.NullOr(Draft),
	/** The role's `updatedAt` when the drafts began, so a save is refused over a change made since. */
	draftBase: Schema.NullOr(Schema.Number),
	/** What the last save sent, until one succeeds: a failed save may have stored it all the same. */
	submitted: Schema.NullOr(RoleDraft),
	/** The role as the last save answered, over the list until the list catches up. */
	saved: Schema.NullOr(CustomRoleResponse),
	tab: EditorTab,
	filter: Schema.String,
	show: PermissionFilter,
	/** The role the permissions are compared with, a role key; `null` is the usual baseline. */
	compare: Schema.NullOr(Schema.String),
	collapsedGroups: Schema.Array(Schema.String),
	/** What the namespace picker's input holds: a namespace typed there is offered too. */
	typedNamespace: Schema.String,
	isSaving: Schema.Boolean,
	/** The last save failed. It may have stored the role before reaching every member. */
	isSaveUnfinished: Schema.Boolean,
	create: CreateDraft,
})
export type RoleEditorModel = typeof RoleEditorModel.Type

export const CLOSED_CREATE: CreateDraft = {
	isOpen: false,
	name: "",
	description: "",
	template: NO_TEMPLATE,
	isCreating: false,
	error: null,
}

export const ROLE_EDITOR_ENTRY: RoleEditorModel = {
	draft: null,
	draftBase: null,
	submitted: null,
	saved: null,
	tab: "permissions",
	filter: "",
	show: "all",
	compare: null,
	collapsedGroups: [],
	typedNamespace: "",
	isSaving: false,
	isSaveUnfinished: false,
	create: CLOSED_CREATE,
}

export const RoleEditorMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	ToggledPermission: { permission: Policy.PermissionName },
	ToggledLimit: {},
	ChangedNamespaces: { selected: Schema.Array(Schema.String) },
	TypedNamespace: { value: Schema.String },
	ToggledGroup: { group: Schema.String },
	ChangedFilter: { value: Schema.String },
	ClearedFilter: {},
	ChangedShow: { show: PermissionFilter },
	PickedCompare: { value: Schema.String },
	PickedTab: { value: Schema.String },
	ClickedDiscard: {},
	ClickedSave: {},
	SucceededSave: { role: CustomRoleResponse },
	FailedSave: { error: Schema.String },
	ClickedDuplicate: {},
	ClosedCreate: {},
	ChangedCreateName: { value: Schema.String },
	ChangedCreateDescription: { value: Schema.String },
	ChangedTemplate: { value: Schema.String },
	SubmittedCreate: {},
	SucceededCreate: { key: Schema.String, name: Schema.String },
	FailedCreate: { error: Schema.String },
})
export type RoleEditorMessage = typeof RoleEditorMessage.Type

export type RoleEditorQueries = Readonly<{
	list: AsyncResult.AsyncResult<RoleListResponse, LoadFailure>
	members: AsyncResult.AsyncResult<RoleMembersResponse, LoadFailure>
	namespaces: AsyncResult.AsyncResult<ReadonlyArray<string>, LoadFailure>
	grants: AsyncResult.AsyncResult<ReadonlyArray<Policy.Permission> | null>
}>

/** The viewer's grants: none until the session answers, and none kept when it could not be read. */
export const grantsOf = (queries: Pick<RoleEditorQueries, "grants">): ReadonlyArray<Policy.Permission> =>
	AsyncResult.isSuccess(queries.grants) ? (queries.grants.value ?? []) : []

/** The viewer may create, change and delete roles (`roles:manage`). */
export const canManageRoles = (grants: ReadonlyArray<Policy.Permission>): boolean =>
	Policy.can(grants, "roles:manage")

/** The list with the last save's answer in place of the role it saved, whichever is newer. */
const withSaved = (list: RoleListResponse, saved: CustomRoleResponse | null): RoleListResponse =>
	saved === null
		? list
		: new RoleListResponse({
				builtIn: list.builtIn,
				custom: Arr.map(list.custom, (role) =>
					role.id === saved.id && role.updatedAt <= saved.updatedAt ? saved : role,
				),
				customRoleLimit: list.customRoleLimit,
				holders: list.holders,
			})

/** The list as the page reads it, once it answered. */
export const listOf = (
	model: Pick<RoleEditorModel, "saved">,
	queries: Pick<RoleEditorQueries, "list">,
): RoleListResponse | null =>
	AsyncResult.isSuccess(queries.list) ? withSaved(queries.list.value, model.saved) : null

/** Every role, the built-in ones until the list loads. */
export const entriesOf = (
	model: Pick<RoleEditorModel, "saved">,
	queries: Pick<RoleEditorQueries, "list">,
): ReadonlyArray<RoleEntry> => {
	const list = listOf(model, queries)
	return list === null ? builtInEntries : roleEntries(list)
}
