// The Foldkit rules form's tests, on the native form state.
import { PrReviewRepositoryConfig } from "@maple/domain/http"

import { describe, expect, it } from "vitest"
import {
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

	it("unsaved edits stay when the rules are read again, and saved ones follow what was read", () => {
		const reread = new PrReviewRepositoryConfig({ dailyLimit: 40 })
		const edited = step(org, Msg.ChangedText({ field: "instructions", value: "Check migrations" })).model
		expect(viewOf(edited, reread, null).state.instructions).toBe("Check migrations")

		const undone = step(edited, Msg.ChangedText({ field: "instructions", value: "" })).model
		const elsewhere = new PrReviewRepositoryConfig({ dailyLimit: 40, instructions: "From a colleague" })
		expect(viewOf(undone, elsewhere, null).state.instructions).toBe("From a colleague")

		const saved = step(edited, Msg.ClickedSave()).model
		expect(viewOf(saved, elsewhere, null).state.instructions).toBe("From a colleague")
	})
})
