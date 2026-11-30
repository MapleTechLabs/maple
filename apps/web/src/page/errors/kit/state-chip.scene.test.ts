import type { HtmlBuilder } from "foldkit/html"
import { expect, given, role, scene } from "foldkit/scene"
import { describe, test } from "vitest"
import type { InvestigationSummary } from "./error-signal"
import { investigationStatusBadge } from "../../investigations/kit"
import { investigationChip } from "./state-chip"

// The compact chip hides its label below the wide layout; the button must still be named.

type Message = "opened"

const config = {
	update: (model: InvestigationSummary, _message: Message) => ({ model }),
	view: (model: InvestigationSummary, h: HtmlBuilder<Message>) =>
		h.main(
			[],
			[
				investigationChip<Message>(h, model, {
					compact: true,
					withConfidence: true,
					onOpen: "opened",
				}),
			],
		),
}

describe("investigation chip", () => {
	test("a compact chip is a button named by its state and the confidence it shows", () => {
		scene(
			config,
			given({ id: "inv_1", status: "diagnosed", confidence: "high" }),
			expect(role("button", { name: "Open investigation: Diagnosed, high confidence" })).toExist(),
		)
	})

	test("a state that shows no confidence names only the state", () => {
		scene(
			config,
			given({ id: "inv_2", status: "inconclusive", confidence: null }),
			expect(role("button", { name: "Open investigation: Inconclusive" })).toExist(),
		)
	})
})

// The error's chip and the investigations pages' badge name a state with one word.
const bothViews = {
	update: config.update,
	view: (model: InvestigationSummary, h: HtmlBuilder<Message>) =>
		h.main(
			[],
			[
				investigationChip<Message>(h, model, { onOpen: "opened" }),
				h.section([h.AriaLabel("Investigations list")], [investigationStatusBadge(h, model.status)]),
			],
		),
}

describe("investigation state words", () => {
	test("a running investigation reads Investigating on the error and in the list", () => {
		scene(
			bothViews,
			given({ id: "inv_3", status: "investigating", confidence: null }),
			expect(role("button", { name: "Open investigation: Investigating" })).toExist(),
			expect(role("region", { name: "Investigations list" })).toHaveText("Investigating"),
		)
	})

	test("a failed investigation reads Failed on the error and in the list", () => {
		scene(
			bothViews,
			given({ id: "inv_4", status: "failed", confidence: null }),
			expect(role("button", { name: "Open investigation: Failed" })).toExist(),
			expect(role("region", { name: "Investigations list" })).toHaveText("Failed"),
		)
	})
})
