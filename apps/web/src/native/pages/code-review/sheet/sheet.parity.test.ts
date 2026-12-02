// Baselines: the Foldkit review sheet's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Dialog from "@maple/views/ui/dialog"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { type ReviewSheet, SheetMessage } from "../../../../page/code-review/kit/review-sheet"
import { initSheet, syncSheet, updateSheet } from "../../../../page/code-review/kit/review-sheet-update"
import { view } from "../../../../page/code-review/kit/review-sheet-view"
import type { Answer } from "../analytics/states"
import { NOW, orgId } from "../fixture-data"
import { REVIEW } from "./fixture-data"
import { SHEET_STATES, type SheetAnswers } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
export const SHEET_ID = "code-review-pull-requests-review"

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const step = (sheet: ReviewSheet, message: SheetMessage) => updateSheet(sheet, message, context).sheet

const sheetOf = (answers: SheetAnswers): ReviewSheet => {
	const opened = syncSheet(initSheet(SHEET_ID), REVIEW, context, NOW).sheet
	// Settled open, as the Effect UI dialog draws an entering sheet on the server.
	const open = { ...opened, dialog: Dialog.init(SHEET_ID, "sheet", { isOpen: true }) }
	if (answers.detail === undefined) return open
	const key = open.detail.key ?? ""
	const loaded = step(open, SheetMessage.CompletedFetchDetail({ key, result: resultOf(answers.detail) }))
	if (!("ok" in answers.detail)) return loaded
	const clocked = step(loaded, SheetMessage.ReadCiClock({ key, nowMs: NOW }))
	return answers.runs === undefined
		? clocked
		: step(
				clocked,
				SheetMessage.CompletedFetchCiRuns({
					key: clocked.ciRuns.key ?? "",
					result: resultOf(answers.runs),
				}),
			)
}

const windowOf = (answers: SheetAnswers) =>
	answers.timePreset === undefined ? {} : { timePreset: answers.timePreset }

describe("code review sheet baselines", () => {
	it.each(SHEET_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<SheetMessage>(
			(h) => view(sheetOf(answers), { timeZone: "UTC", window: windowOf(answers) }, h) ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
