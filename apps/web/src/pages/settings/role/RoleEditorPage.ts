/** `/settings/roles/:roleId`: one role's name, description, permissions and holders. */
import { RoleKey } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { appRequestsLayer, Navigate, toast } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListOrgRoles, ListRecentNamespaces, ListRoleMembers } from "../../../queries/settings-roles"
import { settingsTabLabels } from "../page/nav"
import { canSubmitCreate, copyName, startingNamespaces, startingPermissions } from "../roles/model"
import { isTickable, roleHref, rolesHref } from "../roles/roles"
import { DuplicateRole, RetryRole, SaveRole } from "./commands"
import {
	type Ctx,
	currentDraft,
	isEditable,
	isStoredAs,
	isValidDraft,
	roleOf,
	savePayload,
	toggled,
	toggledLimit,
	hasSaveToFinish,
	unsavedChanges,
} from "./derive"
import {
	canManageRoles,
	CLOSED_CREATE,
	type Draft,
	EditorTab,
	entriesOf,
	grantsOf,
	listOf,
	ROLE_EDITOR_ENTRY,
	RoleEditorMessage as Msg,
	RoleEditorModel,
	RoleEditorProps,
} from "./model"
import { roleEditorView } from "./view"

export const roleEditorBreadcrumbs = [
	{ label: "Settings", href: "/settings" },
	{ label: settingsTabLabels.roles, href: rolesHref() },
]

const decodeRoleKey = Schema.decodeUnknownOption(RoleKey)
const isEditorTab = Schema.is(EditorTab)

export const RoleEditorDef = Html.component({
	name: "RoleEditorPage",
	props: RoleEditorProps,
	model: RoleEditorModel,
	message: Msg,
	queries: {
		list: { query: ListOrgRoles, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// A key that names no role has no holders to read.
		members: {
			query: ListRoleMembers,
			args: ({ props }) =>
				Option.match(decodeRoleKey(props.roleId), {
					onNone: () => undefined,
					onSome: (roleId) => ({ roleId }),
				}),
		},
		namespaces: { query: ListRecentNamespaces, args: ({ props }) => ({ orgId: props.context.orgId }) },
		grants: { query: ReadSessionGrants, args: ({ props }) => ({ orgId: props.context.orgId }) },
	},
})

type Impl = Parameters<typeof RoleEditorDef.make>[0]
type Dollar = Parameters<Extract<Impl["update"], { readonly ClickedRetry: unknown }>["ClickedRetry"]>[0]

const ctxOf = ($: Dollar): Ctx => ({ model: $.model, props: $.props, queries: $.queries })

/** The custom role this page edits, as the list has it. */
const customRoleOf = ($: Dollar) =>
	Option.flatMap(roleOf(ctxOf($)), ({ ref }) =>
		ref._tag === "Custom"
			? Arr.findFirst(listOf($.model, $.queries)?.custom ?? [], (custom) => custom.id === ref.id)
			: Option.none(),
	)

/** An edit to the drafts, for a viewer who may change this custom role; a save under way would drop it. */
const editDraft = ($: Dollar, edit: (draft: Draft) => Draft) => {
	const ctx = ctxOf($)
	if (!isEditable(ctx) || $.model.isSaving) return $.model
	return $.evolve({
		draft: edit(currentDraft(ctx)),
		draftBase:
			$.model.draft === null
				? Option.getOrNull(Option.map(customRoleOf($), (custom) => custom.updatedAt))
				: $.model.draftBase,
	})
}

const withCreate = ($: Dollar, fields: Partial<RoleEditorModel["create"]>) =>
	$.evolve({ create: { ...$.model.create, ...fields } })

const update: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryRole.make({})),
	ChangedName: ($, { value }) => editDraft($, (draft) => ({ ...draft, name: value })),
	ChangedDescription: ($, { value }) => editDraft($, (draft) => ({ ...draft, description: value })),
	ToggledPermission: ($, { permission }) =>
		editDraft($, (draft) =>
			isTickable(permission) && (!draft.isLimited || Policy.holdableWhenScoped(permission))
				? toggled(draft, permission)
				: draft,
		),
	ToggledLimit: ($) => editDraft($, toggledLimit),
	ChangedNamespaces: ($, { selected }) => editDraft($, (draft) => ({ ...draft, namespaces: selected })),
	TypedNamespace: ($, { value }) => $.evolve({ typedNamespace: value }),
	ToggledGroup: ($, { group }) =>
		$.evolve({
			collapsedGroups: $.model.collapsedGroups.includes(group)
				? Arr.filter($.model.collapsedGroups, (id) => id !== group)
				: [...$.model.collapsedGroups, group],
		}),
	ChangedFilter: ($, { value }) => $.evolve({ filter: value }),
	ClearedFilter: ($) => $.evolve({ filter: "" }),
	ChangedShow: ($, { show }) => $.evolve({ show }),
	PickedCompare: ($, { value }) => $.evolve({ compare: value }),
	PickedTab: ($, { value }) => (isEditorTab(value) ? $.evolve({ tab: value }) : $.model),
	// The drafts read from the role again.
	ClickedDiscard: ($) =>
		$.model.isSaving
			? $.model
			: $.evolve({ draft: null, draftBase: null, submitted: [], isSaveUnfinished: false }),
	ClickedSave: ($) => {
		const ctx = ctxOf($)
		const draft = currentDraft(ctx)
		const hasNothingToSave = unsavedChanges(ctx) === 0 && !hasSaveToFinish(ctx)
		if (!isEditable(ctx) || $.model.isSaving || hasNothingToSave || !isValidDraft(draft)) return $.model
		return Option.match(customRoleOf($), {
			onNone: () => $.model,
			onSome: (custom) => {
				const { draftBase, submitted } = $.model
				// This editor's own failed save moved the role on, so the next one starts from there.
				const isOwnSave = Arr.some(submitted, (sent) => isStoredAs(custom, sent))
				const expectedUpdatedAt = isOwnSave ? custom.updatedAt : (draftBase ?? custom.updatedAt)
				const payload = savePayload(draft)
				return $.evolve({
					isSaving: true,
					draftBase: expectedUpdatedAt,
					submitted: [...submitted, payload],
				}).run(SaveRole.make({ roleId: custom.id, payload, expectedUpdatedAt }))
			},
		})
	},
	// The saved role stands in for the listed one, so the drafts read from it at once.
	SucceededSave: ($, { role }) =>
		$.evolve({
			isSaving: false,
			isSaveUnfinished: false,
			saved: role,
			draft: null,
			draftBase: null,
			submitted: [],
		}).run(toast("success", `${role.name} saved`)),
	FailedSave: ($, { error }) =>
		$.evolve({ isSaving: false, isSaveUnfinished: true }).run(
			toast("error", "Couldn't save the role", error),
		),
	ClickedDuplicate: ($) => {
		if (!canManageRoles(grantsOf($.queries))) return $.model
		const source = roleOf(ctxOf($))
		return $.evolve({
			create: {
				...CLOSED_CREATE,
				isOpen: true,
				name: Option.match(source, { onNone: () => "", onSome: (role) => copyName(role.name) }),
				description: Option.match(source, {
					onNone: () => "",
					onSome: (role) => Str.slice(0, Policy.CUSTOM_ROLE_DESCRIPTION_MAX)(role.description),
				}),
				template: Option.match(source, {
					onNone: () => CLOSED_CREATE.template,
					onSome: (role) => role.key,
				}),
			},
		})
	},
	// Held open while the role is being created, so its answer lands in the dialog that sent it.
	ClosedCreate: ($) => ($.model.create.isCreating ? $.model : withCreate($, { isOpen: false })),
	ChangedCreateName: ($, { value }) => withCreate($, { name: value, error: null }),
	ChangedCreateDescription: ($, { value }) => withCreate($, { description: value }),
	ChangedTemplate: ($, { value }) => withCreate($, { template: value }),
	SubmittedCreate: ($) => {
		const { create } = $.model
		const entries = entriesOf($.model, $.queries)
		return create.isCreating || !canSubmitCreate(create) || !canManageRoles(grantsOf($.queries))
			? $.model
			: withCreate($, { isCreating: true, error: null }).run(
					DuplicateRole.make({
						name: Str.trim(create.name),
						description: Str.trim(create.description),
						permissions: startingPermissions(create, entries),
						namespaces: startingNamespaces(create, entries),
					}),
				)
	},
	// Created, the role opens in its editor to choose its permissions.
	SucceededCreate: ($, { key, name }) =>
		$.evolve({ create: CLOSED_CREATE }).run(
			Navigate.make({
				url: roleHref(key),
				isReplace: false,
				toast: { type: "success", title: `${name} created`, description: "" },
			}),
		),
	FailedCreate: ($, { error }) => withCreate($, { isCreating: false, error }),
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const roleEditorImpl: Impl = {
	init: ($) => $.set(ROLE_EDITOR_ENTRY),
	update,
	subscriptions: ($) => [
		reportBreadcrumbs(roleEditorBreadcrumbs),
		confirmUnsavedEdits(
			!$.model.isSaving && unsavedChanges($) > 0,
			"This role has changes you have not saved. Leave without saving them?",
		),
	],
	view: (h, model) => roleEditorView(h, { model, props: h.props, queries: h.queries }),
}

/** The editor entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededRoleEditor = (seed: Partial<RoleEditorModel>) =>
	RoleEditorDef.make({ ...roleEditorImpl, init: ($) => $.set({ ...ROLE_EDITOR_ENTRY, ...seed }) })

export const roleEditorLayers = [
	ListOrgRoles.layer,
	ListRoleMembers.layer,
	ListRecentNamespaces.layer,
	ReadSessionGrants.layer,
	SaveRole.layer,
	DuplicateRole.layer,
	RetryRole.layer,
	...appRequestsLayer,
] as const

export const RoleEditorPageNoDeps = RoleEditorDef.make(roleEditorImpl)

export const RoleEditorPage = RoleEditorPageNoDeps.pipe(Component.provide([...roleEditorLayers]))
