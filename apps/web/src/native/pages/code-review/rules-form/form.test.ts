// The Foldkit rules form's tests, on the native form state.
import { PrReviewRepositoryConfig } from "@maple/domain/http"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	completeSave,
	initRulesForm,
	type RulesFormMessage,
	RulesFormMessage as Msg,
	type RulesFormModel,
	updateRulesForm,
	viewOf,
} from "./form"

const CONFIG = new PrReviewRepositoryConfig({ dailyLimit: 40 })

/** Steps the organization form over `config`. */
const step = (model: RulesFormModel, message: RulesFormMessage, config = CONFIG) =>
	updateRulesForm(viewOf(model, config, null), message)

const org = initRulesForm("defaults", "organization")

describe("review rules form", () => {
	it("Save reports the config with built-in defaults left out", () => {
		const edited = step(org, Msg.ChangedText({ field: "instructions", value: " Be terse. " }))
		const saved = step(edited.model, Msg.ClickedSave())
		expect(saved.save).toEqual(
			new PrReviewRepositoryConfig({ instructions: "Be terse.", dailyLimit: 40 }),
		)
		expect(saved.model.isSaving).toBe(true)
	})

	it("an edit made while saving survives the refetched config", () => {
		const saving = step(org, Msg.ClickedSave()).model
		const editing = step(saving, Msg.ChangedText({ field: "dailyLimit", value: "12" })).model
		const settled = completeSave(editing, Option.none())
		const refetched = new PrReviewRepositoryConfig({ dailyLimit: 40 })
		expect(viewOf(settled, refetched, null).state.dailyLimit).toBe("12")
	})

	it("a refetch replaces a form not edited since Save", () => {
		const edited = step(org, Msg.ChangedText({ field: "dailyLimit", value: "12" })).model
		const saved = completeSave(step(edited, Msg.ClickedSave()).model, Option.none())
		const refetched = new PrReviewRepositoryConfig({ dailyLimit: 12 })
		const view = viewOf(saved, refetched, null)
		expect(view.state.dailyLimit).toBe("12")
		expect(view.state).toEqual(view.saved)
	})

	it("outside contributors stay off until switched on, and a repository can opt out of the organization's yes", () => {
		expect(viewOf(org, CONFIG, null).state.reviewExternalContributors).toBe("off")
		const on = step(org, Msg.ToggledSwitch({ field: "reviewExternalContributors" }))
		expect(step(on.model, Msg.ClickedSave()).save).toEqual(
			new PrReviewRepositoryConfig({ dailyLimit: 40, reviewExternalContributors: true }),
		)

		const repo = initRulesForm("repo", "repository")
		const empty = new PrReviewRepositoryConfig({})
		const inherited = new PrReviewRepositoryConfig({ reviewExternalContributors: true })
		expect(viewOf(repo, empty, inherited).state.reviewExternalContributors).toBe("inherit")
		const optOut = updateRulesForm(
			viewOf(repo, empty, inherited),
			Msg.PickedSelect({ field: "reviewExternalContributors", value: "off" }),
		)
		expect(updateRulesForm(viewOf(optOut.model, empty, inherited), Msg.ClickedSave()).save).toEqual(
			new PrReviewRepositoryConfig({ reviewExternalContributors: false }),
		)
	})

	it("Reset puts back what was saved", () => {
		const edited = step(org, Msg.ToggledSwitch({ field: "reviewDrafts" }))
		expect(viewOf(edited.model, CONFIG, null).state.reviewDrafts).toBe("on")
		const reset = step(edited.model, Msg.ClickedReset())
		expect(viewOf(reset.model, CONFIG, null).state.reviewDrafts).toBe("off")
	})
})
