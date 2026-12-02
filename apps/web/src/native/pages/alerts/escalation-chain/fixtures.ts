// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The escalation chain editor on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Array as Arr, Effect, Layer, Option, Stream } from "effect"
import { routingTabHref } from "../../../../page/alerts/shared/escalation-chains"
import { appRequestsLayer, LeavePage, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { AlertDestinationRows } from "../../../queries/alerts"
import {
	ListOnCallSchedules,
	RefreshEscalationChain,
	RetrieveEscalationChain,
} from "../../../queries/escalation"
import { ListOrgMembers } from "../../../queries/oncall"
import { AlertRuleRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENTRY_MODEL, EscalationChainDef, type EscalationChainModel } from "./def"
import { escalationChainImpl } from "./EscalationChainPage"
import {
	addTarget,
	editStep,
	emptyForm,
	type Form,
	formFromChain,
	insertStep,
	isSameChain,
	payloadOf,
	targetOfKey,
} from "./form"
import { DeleteChain, SaveChain } from "./messages"
import type { ChainAnswers, ChainEdit } from "./states"

const read = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	answer === undefined
		? Effect.never
		: "ok" in answer
			? Effect.succeed(answer.ok)
			: Effect.fail(answer.failed)

const fixtureData = (answers: ChainAnswers) =>
	Layer.mergeAll(
		RetrieveEscalationChain.toLayer(() => read(answers.existing)),
		ListOrgMembers.toLayer(() => read(answers.members)),
		ListOnCallSchedules.toLayer(() => read(answers.schedules)),
		AlertDestinationRows.toLayer(() =>
			answers.destinations === undefined ? Stream.never : Stream.make(answers.destinations),
		),
		AlertRuleRows.toLayer(() =>
			answers.rules === undefined
				? Stream.never
				: Stream.make({ _tag: "Rows" as const, rows: answers.rules }),
		),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		RefreshEscalationChain.toLayer(() => Effect.void),
		SaveChain.toLayer(() => Effect.never),
		DeleteChain.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const chainFixtureLayer = (answers: ChainAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		LeavePage.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport, on a session. */
export const chainFixtureProps = (orgId: string, answers: ChainAnswers) => ({
	chainId: answers.chainId ?? null,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

const openedForm = (answers: ChainAnswers): Form | null =>
	answers.chainId === undefined
		? emptyForm
		: answers.existing !== undefined && "ok" in answers.existing
			? formFromChain(answers.existing.ok)
			: null

/** The Model the answers' edits leave, as the page's update would. */
export const chainSeed = (answers: ChainAnswers): EscalationChainModel => {
	const opened = openedForm(answers)
	const mayManage = Policy.can(answers.grants ?? [], "oncall:manage")
	const step = (model: EscalationChainModel, edit: ChainEdit): EscalationChainModel => {
		const form = model.form ?? opened
		const withForm = (change: (current: Form) => Form): EscalationChainModel =>
			form === null || !mayManage || model.isSaving ? model : { ...model, form: change(form) }
		switch (edit._tag) {
			case "Name":
				return withForm((current) => ({ ...current, name: edit.value }))
			case "Wait":
				return withForm((current) =>
					editStep(current, edit.key, (draft) => ({ ...draft, waitMinutes: edit.value })),
				)
			case "Insert":
				return withForm((current) => insertStep(current, edit.index))
			case "Pick":
				return Option.match(targetOfKey(edit.value), {
					onNone: () => model,
					onSome: (target) => withForm((current) => addTarget(current, edit.key, target)),
				})
			case "Save":
				return form === null
					? model
					: Option.isNone(payloadOf(form))
						? { ...model, form, isShowingErrors: true }
						: { ...model, form, isSaving: true, isShowingErrors: true, saveFailure: null }
			case "SaveFailed":
				return { ...model, isSaving: false, saveFailure: edit.failure }
			case "Delete":
				return { ...model, isDeleteOpen: true, deleteError: null }
			case "ConfirmDelete":
				return { ...model, isDeleting: true, deleteError: null }
			case "DeleteFailed":
				return { ...model, isDeleting: false, deleteError: edit.failure.message }
			case "Cancel":
				return form !== null && opened !== null && model.form !== null && !isSameChain(form, opened)
					? { ...model, isLeaveOpen: true, pendingLeaveUrl: routingTabHref() }
					: model
		}
	}
	return Arr.reduce(answers.edits ?? [], ENTRY_MODEL, step)
}

/** The page entered over `seed`. */
export const seededChainPage = (seed: EscalationChainModel) =>
	EscalationChainDef.make({ ...escalationChainImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const chainIslandFixturePage = (answers: ChainAnswers) =>
	seededChainPage(chainSeed(answers)).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
