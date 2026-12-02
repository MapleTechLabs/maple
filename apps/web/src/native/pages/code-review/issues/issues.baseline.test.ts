// Baselines: the Foldkit Issues tab's HTML per state, written while it still renders.
import type { LoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Result } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { FrameMessage } from "../../../../page/code-review/kit/frame"
import { SheetMessage } from "../../../../page/code-review/kit/review-sheet"
import { Message, type Model } from "../../../../page/code-review/issues/model"
import { init, update } from "../../../../page/code-review/issues/update"
import { view } from "../../../../page/code-review/issues/view"
import type { Answer } from "../analytics/states"
import { ANALYTICS, GITHUB, NOW, orgId, WINDOW } from "../fixture-data"
import { type IssuesAnswers, ISSUES_STATES } from "./states"

const context: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }

type Step = (model: Model) => ReadonlyArray<Message>

const resultOf = <A>(answer: Answer<A>): Result.Result<A, LoadFailure> =>
	"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)

const frame = (message: FrameMessage) => Message.GotFrameMessage({ message })
const sheet = (message: SheetMessage) => Message.GotSheetMessage({ message })

const findingsStep =
	(answers: IssuesAnswers): Step =>
	(model) =>
		answers.findings === undefined
			? []
			: [
					Message.CompletedFetchFindings({
						key: model.findings.key ?? "",
						result: resultOf(answers.findings),
					}),
				]

const stepsOf = (answers: IssuesAnswers): ReadonlyArray<Step> => [
	() => [frame(FrameMessage.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load" }))],
	(model) => [
		frame(
			FrameMessage.CompletedFetchGithubStatus({
				key: model.frame.githubStatus.key ?? "",
				result: Result.succeed(GITHUB),
			}),
		),
	],
	(model) => [
		Message.CompletedFetchAuthors({ key: model.authors.key ?? "", result: Result.succeed(ANALYTICS) }),
	],
	findingsStep(answers),
	...Arr.flatMap(Arr.range(1, answers.loadMore ?? 0), () => [
		() => [Message.ClickedLoadMore()],
		findingsStep(answers),
	]),
	() => (answers.isLoadingMore === true ? [Message.ClickedLoadMore()] : []),
	() => (answers.draft === undefined ? [] : [Message.ChangedSearchDraft({ value: answers.draft })]),
	...sheetSteps(answers),
]

function sheetSteps(answers: IssuesAnswers): ReadonlyArray<Step> {
	const given = answers.sheet
	if (given === undefined) return []
	return [
		(model) =>
			given.detail === undefined
				? []
				: [
						sheet(
							SheetMessage.CompletedFetchDetail({
								key: model.sheet.detail.key ?? "",
								result: resultOf(given.detail),
							}),
						),
					],
		(model) =>
			given.detail === undefined
				? []
				: [sheet(SheetMessage.ReadCiClock({ key: model.sheet.detail.key ?? "", nowMs: NOW }))],
		(model) =>
			given.runs === undefined
				? []
				: [
						sheet(
							SheetMessage.CompletedFetchCiRuns({
								key: model.sheet.ciRuns.key ?? "",
								result: resultOf(given.runs),
							}),
						),
					],
	]
}

export const issuesFoldkitModel = (answers: IssuesAnswers): Model => {
	const model = Arr.reduce(
		stepsOf(answers),
		init({ search: answers.search ?? {} }, context).model,
		(current, step) =>
			Arr.reduce(step(current), current, (next, message) => update(next, message, context).model),
	)
	// Settled open, as the Effect UI dialog draws an open sheet on the server.
	return model.sheet.reviewId === null
		? model
		: {
				...model,
				sheet: {
					...model.sheet,
					dialog: Dialog.init(model.sheet.dialog.id, "sheet", { isOpen: true }),
				},
			}
}

describe("code review issues baselines", () => {
	it.each(ISSUES_STATES)("draws %s", async (name, answers) => {
		const html = await foldkitHtml<Message>((h) => view(issuesFoldkitModel(answers), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
