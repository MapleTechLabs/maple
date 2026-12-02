// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The role editor on fixture data, for its tests and lab entries: no API, no writes. */
import type { RoleListResponse, RoleMembersResponse } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option } from "effect"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListOrgRoles, ListRecentNamespaces, ListRoleMembers } from "../../../queries/settings-roles"
import { findRole, roleEntries } from "../roles/roles"
import { DuplicateRole, RetryRole, SaveRole } from "./commands"
import { draftOf } from "./derive"
import type { Draft, RoleEditorModel } from "./model"
import { seededRoleEditor } from "./RoleEditorPage"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

export type RoleEditorAnswers = Readonly<{
	roleId: string
	/** Absent: the session has not answered; `null`: it could not be read. */
	grants?: ReadonlyArray<Policy.Permission> | null | undefined
	list?: Answer<RoleListResponse>
	members?: Answer<RoleMembersResponse>
	namespaces?: Answer<ReadonlyArray<string>>
	/** What the viewer did, as the Model it leaves; `draft` gets the role's drafts to start from. */
	seed?: ((draft: Draft) => Partial<RoleEditorModel>) | undefined
}>

const read = <A>(answer: Answer<A>) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: RoleEditorAnswers) =>
	Layer.mergeAll(
		ListOrgRoles.toLayer(() => read(answers.list)),
		ListRoleMembers.toLayer(() => read(answers.members)),
		ListRecentNamespaces.toLayer(() => read(answers.namespaces)),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		SaveRole.toLayer(() => Effect.never),
		DuplicateRole.toLayer(() => Effect.never),
		RetryRole.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const roleEditorFixtureLayer = (answers: RoleEditorAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport. */
export const roleEditorFixtureProps = (orgId: string, answers: RoleEditorAnswers) => ({
	roleId: answers.roleId,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The drafts the answered role starts with, as the page fills them. */
const startingDraft = (answers: RoleEditorAnswers): Draft => {
	const list = answers.list
	const entries = list !== undefined && "ok" in list ? roleEntries(list.ok) : []
	return Option.match(findRole(entries, answers.roleId), {
		onNone: () => draftOf({ name: "", description: "", permissions: [], namespaces: [] }),
		onSome: draftOf,
	})
}

/** The Model the answers' edits leave. */
export const roleEditorSeed = (answers: RoleEditorAnswers): Partial<RoleEditorModel> =>
	answers.seed?.(startingDraft(answers)) ?? {}

/** The page on fixtures, over the answers' seed. */
export const roleEditorFixturePage = (answers: RoleEditorAnswers) => seededRoleEditor(roleEditorSeed(answers))

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const roleEditorIslandFixturePage = (answers: RoleEditorAnswers) =>
	roleEditorFixturePage(answers).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
