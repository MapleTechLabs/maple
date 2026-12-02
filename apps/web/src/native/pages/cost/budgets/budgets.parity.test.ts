// Baselines: the Foldkit Budgets page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/cost/budgets/model"
import { enter, update } from "../../../../page/cost/budgets/update"
import { view } from "../../../../page/cost/budgets/view"
import { BUDGETS, type BudgetsAnswers, type BudgetsEdit, BUDGETS_STATES } from "./states"

const ORG = "org_acme"
const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const first = BUDGETS.budgets[0]

const editMessage = (edit: BudgetsEdit): ReadonlyArray<Message> => {
	if (first === undefined) return []
	switch (edit) {
		case "toggle":
			return [Message.ToggledBudget({ id: first.id })]
		case "toggled":
			return [
				Message.CompletedToggle({
					id: first.id,
					result: Result.succeed({ ...first, enabled: false }),
				}),
			]
		case "delete":
			return [Message.ClickedDelete({ id: first.id })]
		case "deleting":
			return [Message.ClickedConfirmDelete()]
	}
}

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: BudgetsAnswers): ReadonlyArray<Step> => [
	() =>
		answers.grants === undefined
			? []
			: [Message.CompletedReadGrants({ orgId: ORG, grants: [...answers.grants] })],
	() =>
		answers.sources === undefined
			? []
			: [Message.CompletedFetchSources({ orgId: ORG, sources: answers.sources })],
	(model) =>
		answers.list === undefined
			? []
			: [
					Message.CompletedFetchBudgets({
						key: model.list.key ?? "",
						result:
							"ok" in answers.list
								? Result.succeed(answers.list.ok)
								: Result.fail(answers.list.failed),
					}),
				],
	() => Arr.flatMap(answers.edits ?? [], editMessage),
]

/** The delete dialog as it draws once its entering transition has run, as a native dialog draws it. */
const settled = (model: Model): Model => ({
	...model,
	deleteDialog: {
		...model.deleteDialog,
		animation: { ...model.deleteDialog.animation, transitionState: "Idle" },
	},
})

const modelOf = (answers: BudgetsAnswers): Model =>
	settled(
		Arr.reduce(stepsOf(answers), enter(context, answers.isSelfHosted !== true).model, (model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
		),
	)

describe("budgets page baselines", () => {
	it.each(BUDGETS_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
