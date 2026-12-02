// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import { Array as Arr, Effect, Layer } from "effect"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ListCostBudgets, ReadCostSources, RefreshCostBudgets } from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BudgetsDef, type BudgetsModel, ENTRY_MODEL } from "./def"
import { budgetsImpl } from "./BudgetsPage"
import { DeleteCostBudget, SaveBudgetEnabled } from "./messages"
import { BUDGETS, type BudgetsAnswers } from "./states"

const fixtureData = (answers: BudgetsAnswers) => {
	const { list } = answers
	return Layer.mergeAll(
		ListCostBudgets.toLayer(() =>
			list === undefined
				? Effect.never
				: "ok" in list
					? Effect.succeed(list.ok)
					: Effect.fail(list.failed),
		),
		ReadCostSources.toLayer(() => Effect.succeed(answers.sources ?? [])),
		ReadSessionGrants.toLayer(() =>
			answers.grants === undefined ? Effect.never : Effect.succeed(answers.grants),
		),
		RefreshCostBudgets.toLayer(() => Effect.void),
		SaveBudgetEnabled.toLayer(() => Effect.never),
		DeleteCostBudget.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const budgetsFixtureLayer = (answers: BudgetsAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props in `orgId` at UTC on a desktop viewport; on a session unless self-hosted. */
export const budgetsFixtureProps = (orgId: string, answers: BudgetsAnswers) => ({
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: answers.isSelfHosted !== true }),
	media: DESKTOP_MEDIA,
})

/** The Model the answers' edits leave, all on the first budget. */
export const budgetsSeed = (answers: BudgetsAnswers): BudgetsModel => {
	const id = BUDGETS.budgets[0]?.id ?? null
	return Arr.reduce(answers.edits ?? [], ENTRY_MODEL, (model, edit) => {
		if (id === null) return model
		switch (edit) {
			case "toggle":
				return { ...model, togglingIds: [id] }
			case "toggled":
				return { ...model, togglingIds: [] }
			case "delete":
				return { ...model, confirmDeleteId: id }
			case "deleting":
				return { ...model, deletingId: id }
		}
	})
}

/** The page entered over `seed`. */
export const seededBudgetsPage = (seed: BudgetsModel) =>
	BudgetsDef.make({ ...budgetsImpl, init: ($) => $.set(seed) })

/** The page on fixtures with the real app requests, for the shell lab, which mounts it as an island. */
export const budgetsIslandFixturePage = (answers: BudgetsAnswers) =>
	seededBudgetsPage(budgetsSeed(answers)).pipe(
		Component.provide([fixtureData(answers), ...appRequestsLayer]),
	)
