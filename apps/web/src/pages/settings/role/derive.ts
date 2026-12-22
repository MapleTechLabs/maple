/** What the role editor derives from its Model, props and reads: the drafts, the rules on ticking. */
import type { CustomRoleResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	findRole,
	isValidRoleDescription,
	isValidRoleName,
	type RoleDraft,
	type RoleEntry,
	tickedPermissions,
} from "../roles/roles"
import {
	canManageRoles,
	type Draft,
	entriesOf,
	grantsOf,
	type RoleEditorModel,
	type RoleEditorProps,
	type RoleEditorQueries,
} from "./model"

export type Ctx = Readonly<{ model: RoleEditorModel; props: RoleEditorProps; queries: RoleEditorQueries }>

/** The role the page is for, once the list answers (a built-in one before). */
export const roleOf = (ctx: Pick<Ctx, "model" | "props" | "queries">): Option.Option<RoleEntry> =>
	findRole(entriesOf(ctx.model, ctx.queries), ctx.props.roleId)

/** The drafts as a role holds them. */
export const draftOf = (
	role: Pick<RoleEntry, "name" | "description" | "permissions" | "namespaces">,
): Draft => ({
	name: role.name,
	description: role.description,
	permissions: tickedPermissions(role.permissions),
	autoTicked: [],
	isLimited: role.namespaces.length > 0,
	namespaces: role.namespaces,
	setAside: null,
})

const EMPTY_DRAFT: Draft = {
	name: "",
	description: "",
	permissions: [],
	autoTicked: [],
	isLimited: false,
	namespaces: [],
	setAside: null,
}

/** Whether the list answered, which fills the drafts. */
export const isListLoaded = (ctx: Pick<Ctx, "queries">): boolean => AsyncResult.isSuccess(ctx.queries.list)

/** The drafts: edited, else the role's once the list answers, else empty. */
export const currentDraft = (ctx: Ctx): Draft =>
	ctx.model.draft ??
	(isListLoaded(ctx)
		? Option.match(roleOf(ctx), { onNone: () => EMPTY_DRAFT, onSome: draftOf })
		: EMPTY_DRAFT)

/** A custom role, and a viewer who may change roles. */
export const isEditable = (ctx: Ctx): boolean =>
	canManageRoles(grantsOf(ctx.queries)) && Option.exists(roleOf(ctx), (role) => !role.isBuiltIn)

const differs = (a: ReadonlyArray<Policy.Permission>, b: ReadonlyArray<Policy.Permission>) =>
	Arr.filter(Policy.allPermissions, (permission) => a.includes(permission) !== b.includes(permission))

/** The namespaces the draft limits the role to: none while the limit is off. */
export const draftNamespaces = (draft: Draft): ReadonlyArray<string> =>
	draft.isLimited ? Policy.normalizeNamespaces(draft.namespaces) : []

const sameNamespaces = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
	a.length === b.length && Arr.every(a, (namespace, index) => namespace === b[index])

/** A failed save can store the role and miss some members: saving the same drafts again finishes it. */
export const hasSaveToFinish = (ctx: Ctx): boolean =>
	ctx.model.isSaveUnfinished && ctx.model.draft !== null && unsavedChanges(ctx) === 0

/** Changes not saved yet: each permission added or removed, a new name, a new description and a new namespace limit. */
export const unsavedChanges = (ctx: Ctx): number => {
	const draft = ctx.model.draft
	if (draft === null || !isListLoaded(ctx)) return 0
	return Option.match(roleOf(ctx), {
		onNone: () => 0,
		onSome: (role) =>
			Num.sum(
				Num.sum(
					Num.sum(
						differs(tickedPermissions(role.permissions), draft.permissions).length,
						Str.trim(draft.name) === role.name ? 0 : 1,
					),
					Str.trim(draft.description) === role.description ? 0 : 1,
				),
				sameNamespaces(Policy.normalizeNamespaces(role.namespaces), draftNamespaces(draft)) ? 0 : 1,
			),
	})
}

/** The ticked permissions that need `permission`: while any stays ticked, so does it. */
export const requiredBy = (
	permissions: ReadonlyArray<Policy.Permission>,
	permission: Policy.Permission,
): ReadonlyArray<Policy.Permission> =>
	Arr.filter(permissions, (held) => Policy.implicationsOf(held).includes(permission))

/**
 * Ticking adds what the permission implies, remembered as ticked for it. Unticking one another ticked
 * permission needs does nothing; unticking any other also unticks what it alone had ticked.
 */
export const toggled = (draft: Draft, permission: Policy.Permission): Draft => {
	const { permissions, autoTicked } = draft
	if (!permissions.includes(permission)) {
		const next = Policy.withImplied([...permissions, permission])
		const added = Arr.filter(next, (held) => held !== permission && !permissions.includes(held))
		return { ...draft, permissions: next, autoTicked: Arr.union(autoTicked, added) }
	}
	if (requiredBy(permissions, permission).length > 0) return draft
	const implied = Policy.implicationsOf(permission)
	const kept = Arr.filter(
		permissions,
		(held) => held !== permission && !(implied.includes(held) && autoTicked.includes(held)),
	)
	// Whatever a remaining permission still needs comes back.
	const next = Policy.withImplied(kept)
	return { ...draft, permissions: next, autoTicked: Arr.filter(autoTicked, (held) => next.includes(held)) }
}

const needsEveryNamespace = (permission: Policy.Permission): boolean => !Policy.holdableWhenScoped(permission)

/**
 * Turning the limit on unticks what needs telemetry from every namespace, Read telemetry included,
 * and sets it aside with which ticks were only implied. Turning it off puts exactly that back, even
 * when it is nothing. Only a role that was limited when it loaded gets Read telemetry ticked: it
 * read telemetry before, and goes on reading, now from every namespace.
 */
export const toggledLimit = (draft: Draft): Draft => {
	if (!draft.isLimited) {
		return {
			...draft,
			isLimited: true,
			permissions: Arr.filter(draft.permissions, Policy.holdableWhenScoped),
			autoTicked: Arr.filter(draft.autoTicked, Policy.holdableWhenScoped),
			setAside: {
				permissions: Arr.filter(draft.permissions, needsEveryNamespace),
				autoTicked: Arr.filter(draft.autoTicked, needsEveryNamespace),
			},
		}
	}
	const back = draft.setAside ?? { permissions: ["telemetry:read"] as const, autoTicked: [] }
	const permissions = Policy.withImplied([...draft.permissions, ...back.permissions])
	return {
		...draft,
		isLimited: false,
		permissions,
		autoTicked: Arr.filter(Arr.union(draft.autoTicked, back.autoTicked), (held) =>
			permissions.includes(held),
		),
		setAside: null,
	}
}

export const isNamespace = Schema.is(Policy.RoleNamespace)
const areRoleNamespaces = Schema.is(Policy.RoleNamespaces)

/** The namespaces the org reported lately: only what a role can name, not the empty "not reported" entry. */
export const knownNamespacesOf = (ctx: Pick<Ctx, "queries">): ReadonlyArray<string> =>
	AsyncResult.isSuccess(ctx.queries.namespaces) ? Arr.filter(ctx.queries.namespaces.value, isNamespace) : []

/** The picker's list could not be read: it then offers only the draft's own namespaces. */
export const isNamespaceListFailed = (ctx: Pick<Ctx, "queries">): boolean =>
	AsyncResult.isFailure(ctx.queries.namespaces)

/**
 * The namespaces to pick from: the ones reported lately, the ones the draft already names, and
 * whatever is typed, when it makes a namespace. The list only knows the busiest ones that send
 * spans, so a quieter one, or one that only sends logs or metrics, is added by its exact name.
 */
export const namespaceChoices = (ctx: Ctx): ReadonlyArray<string> => {
	const typed = Str.trim(ctx.model.typedNamespace)
	return Policy.normalizeNamespaces([
		...knownNamespacesOf(ctx),
		...currentDraft(ctx).namespaces,
		...(isNamespace(typed) ? [typed] : []),
	])
}

/** Whether the drafted name, description and namespace limit make a role the API accepts. */
export const isValidDraft = (draft: Draft): boolean =>
	isValidRoleName(draft.name) &&
	isValidRoleDescription(draft.description) &&
	(!draft.isLimited || (draft.namespaces.length > 0 && areRoleNamespaces(draftNamespaces(draft))))

/** The drafts as one update: a rename and a permission change are the same call. */
export const savePayload = (draft: Draft): RoleDraft => ({
	name: Str.trim(draft.name),
	description: Str.trim(draft.description),
	permissions: draft.permissions,
	namespaces: draftNamespaces(draft),
})

/** Whether the listed role is what `submitted` asked for: that save was stored, whatever it answered. */
export const isStoredAs = (role: CustomRoleResponse, submitted: RoleDraft): boolean =>
	role.name === submitted.name &&
	role.description === submitted.description &&
	differs(tickedPermissions(role.permissions), submitted.permissions).length === 0 &&
	sameNamespaces(Policy.normalizeNamespaces(role.namespaces ?? []), submitted.namespaces)

/** Member is the usual baseline; the member role itself is compared with analyst. */
export const compareKeyOf = (ctx: Pick<Ctx, "model" | "props">): string =>
	ctx.model.compare ?? (ctx.props.roleId === "member" ? "analyst" : "member")
