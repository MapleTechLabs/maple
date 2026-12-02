// Baselines: the Foldkit budget editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message, type Model } from "../../../../page/cost/budget-form/model"
import { enter, update } from "../../../../page/cost/budget-form/update"
import { view } from "../../../../page/cost/budget-form/view"
import { AppRoute } from "../../../../route"
import { type BudgetFormAnswers, type BudgetFormEdit, BUDGET_FORM_STATES, ORG } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }

const editMessage = (edit: BudgetFormEdit): Message => {
	switch (edit._tag) {
		case "Text":
			return Message.ChangedText({ field: edit.field, value: edit.value })
		case "Percent":
			return Message.ChangedPercent({ severity: edit.severity, value: edit.value })
		case "ToggleAlert":
			return Message.ToggledAlert({ severity: edit.severity })
		case "Save":
			return Message.ClickedSave()
		case "SaveFailed":
			return Message.CompletedSave({ result: Result.fail(edit.failure) })
	}
}

const outcome = <A, E>(answer: Readonly<{ ok: A }> | Readonly<{ failed: E }>) =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

type Step = (model: Model) => ReadonlyArray<Message>

const stepsOf = (answers: BudgetFormAnswers): ReadonlyArray<Step> => [
	() =>
		answers.isSelfHosted === true || answers.grants === undefined
			? []
			: [
					Message.CompletedReadGrants({
						orgId: ORG,
						grants: answers.grants === null ? null : [...answers.grants],
					}),
				],
	() =>
		answers.destinations === undefined
			? []
			: [Message.UpdatedDestinations({ orgId: ORG, rows: answers.destinations })],
	() =>
		answers.options === undefined
			? []
			: [Message.CompletedFetchOptions({ result: outcome(answers.options) })],
	(model) =>
		answers.existing === undefined || model.existing.key === null
			? []
			: [
					Message.CompletedFetchExisting({
						key: model.existing.key,
						result: outcome(answers.existing),
					}),
				],
	() => Arr.map(answers.edits ?? [], editMessage),
]

const modelOf = (answers: BudgetFormAnswers): Model =>
	Arr.reduce(
		stepsOf(answers),
		enter(
			AppRoute.CostBudgetNew({ search: answers.search ?? {} }),
			context,
			answers.isSelfHosted !== true,
		).model,
		(model, step) =>
			Arr.reduce(step(model), model, (current, message) => update(current, message, context).model),
	)

describe("budget form baselines", () => {
	it.each(BUDGET_FORM_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
